import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const JOB_STATES = Object.freeze({
  CREATED: 'CREATED',
  VALIDATING: 'VALIDATING',
  BLOCKED: 'BLOCKED',
  QUEUED: 'QUEUED',
  RUNNING: 'RUNNING',
  STOPPING: 'STOPPING',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
  NEEDS_REVIEW: 'NEEDS_REVIEW'
});

const TERMINAL_STATES = new Set([
  JOB_STATES.SUCCEEDED,
  JOB_STATES.FAILED,
  JOB_STATES.CANCELLED,
  JOB_STATES.EXPIRED,
  JOB_STATES.NEEDS_REVIEW
]);

const FORBIDDEN_WAL_KEYS = new Set(['png', 'image', 'screenshot', 'base64', 'clipboard', 'text', 'uiXml', 'ocrText', 'bytes']);

function sanitizeWalMeta(obj) {
  if (!obj || typeof obj !== 'object') return {};
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_WAL_KEYS.has(k) || v === undefined) continue;
    if (typeof v === 'string') clean[k] = v.slice(0, 240);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) clean[k] = v;
  }
  return clean;
}

export function createJobStore({ runtimeDir }) {
  mkdirSync(runtimeDir, { recursive: true });
  const walPath = join(runtimeDir, 'jobs.wal.jsonl');
  const jobs = new Map();
  const idempotencyIndex = new Map(); // `${ownerId}|${deviceId}|${idempotencyKey}` -> { jobId, planDigest }

  function appendWal(event, data) {
    const entry = {
      ts: Date.now(),
      event,
      ...sanitizeWalMeta(data)
    };
    mkdirSync(dirname(walPath), { recursive: true });
    appendFileSync(walPath, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  }

  function recoverFromWal() {
    if (!existsSync(walPath)) return { recovered: 0, needsReview: 0 };
    const lines = readFileSync(walPath, 'utf8').split(/\r?\n/).filter(Boolean);
    const stepOpen = new Map(); // jobId -> { stepIndex, mutating }

    for (const line of lines) {
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const jobId = rec.jobId;
      if (!jobId) continue;

      if (rec.event === 'JOB_CREATED') {
        const job = {
          jobId,
          ownerId: rec.ownerId || 'unknown',
          deviceId: rec.deviceId || 'unknown',
          kind: rec.kind || 'unknown',
          planDigest: rec.planDigest || '',
          idempotencyKey: rec.idempotencyKey || '',
          state: JOB_STATES.CREATED,
          completedSteps: 0,
          totalSteps: Number(rec.totalSteps) || 1,
          gateId: null,
          reason: null,
          createdAt: rec.ts || Date.now(),
          updatedAt: rec.ts || Date.now()
        };
        jobs.set(jobId, job);
        if (job.idempotencyKey) {
          idempotencyIndex.set(`${job.ownerId}|${job.deviceId}|${job.idempotencyKey}`, {
            jobId,
            planDigest: job.planDigest
          });
        }
      } else {
        const job = jobs.get(jobId);
        if (!job) continue;
        job.updatedAt = rec.ts || job.updatedAt;
        if (rec.event === 'STATE_CHANGED' && rec.state) {
          job.state = rec.state;
          if (rec.reason !== undefined) job.reason = rec.reason;
          if (rec.gateId !== undefined) job.gateId = rec.gateId;
        } else if (rec.event === 'GATE_RESOLVED') {
          job.gateId = rec.gateId || job.gateId;
          if (rec.approved === false) {
            job.state = JOB_STATES.CANCELLED;
            job.reason = rec.reason || 'GATE_REJECTED';
          }
        } else if (rec.event === 'STEP_STARTED') {
          stepOpen.set(jobId, { stepIndex: Number(rec.stepIndex) || 0, mutating: rec.mutating !== false });
        } else if (rec.event === 'STEP_COMMITTED') {
          stepOpen.delete(jobId);
          job.completedSteps = Math.max(job.completedSteps, Number(rec.completedSteps) || (job.completedSteps + 1));
        } else if (rec.event === 'JOB_FINISHED') {
          stepOpen.delete(jobId);
          job.state = rec.state || JOB_STATES.FAILED;
          job.reason = rec.reason || null;
          if (typeof rec.completedSteps === 'number') job.completedSteps = rec.completedSteps;
        }
      }
    }

    let needsReview = 0;
    for (const [jobId, job] of jobs.entries()) {
      if (TERMINAL_STATES.has(job.state)) continue;
      const open = stepOpen.get(jobId);
      if (open && open.mutating) {
        job.state = JOB_STATES.NEEDS_REVIEW;
        job.reason = 'RECOVERY_REQUIRED';
        needsReview += 1;
        appendWal('JOB_FINISHED', {
          jobId,
          state: JOB_STATES.NEEDS_REVIEW,
          reason: 'RECOVERY_REQUIRED',
          completedSteps: job.completedSteps
        });
      } else if (job.state === JOB_STATES.RUNNING || job.state === JOB_STATES.QUEUED || job.state === JOB_STATES.STOPPING) {
        job.state = JOB_STATES.CANCELLED;
        job.reason = 'BROKER_RESTARTED';
        appendWal('JOB_FINISHED', {
          jobId,
          state: JOB_STATES.CANCELLED,
          reason: 'BROKER_RESTARTED',
          completedSteps: job.completedSteps
        });
      }
    }
    return { recovered: jobs.size, needsReview };
  }

  const recovery = recoverFromWal();

  return {
    walPath,
    recovery,
    findByIdempotency(ownerId, deviceId, idempotencyKey) {
      if (!idempotencyKey) return null;
      const hit = idempotencyIndex.get(`${ownerId}|${deviceId}|${idempotencyKey}`);
      if (!hit) return null;
      const job = jobs.get(hit.jobId);
      return job ? { ...job } : null;
    },
    createJob({ jobId, ownerId, deviceId, kind, planDigest, idempotencyKey = '', totalSteps = 1 }) {
      const now = Date.now();
      const job = {
        jobId,
        ownerId,
        deviceId,
        kind,
        planDigest,
        idempotencyKey,
        state: JOB_STATES.CREATED,
        completedSteps: 0,
        totalSteps,
        gateId: null,
        reason: null,
        createdAt: now,
        updatedAt: now
      };
      jobs.set(jobId, job);
      if (idempotencyKey) {
        idempotencyIndex.set(`${ownerId}|${deviceId}|${idempotencyKey}`, { jobId, planDigest });
      }
      appendWal('JOB_CREATED', { jobId, ownerId, deviceId, kind, planDigest, idempotencyKey, totalSteps });
      return { ...job };
    },
    getJob(jobId) {
      const job = jobs.get(jobId);
      return job ? { ...job } : null;
    },
    listJobs() {
      return [...jobs.values()].map(j => ({ ...j }));
    },
    transition(jobId, state, { reason = undefined, gateId = undefined } = {}) {
      const job = jobs.get(jobId);
      if (!job) return null;
      job.state = state;
      if (reason !== undefined) job.reason = reason;
      if (gateId !== undefined) job.gateId = gateId;
      job.updatedAt = Date.now();
      appendWal('STATE_CHANGED', { jobId, state, reason: job.reason, gateId: job.gateId });
      return { ...job };
    },
    recordPolicyChecked(jobId, decision) {
      appendWal('POLICY_CHECKED', { jobId, decision });
    },
    recordGateResolved(jobId, gateId, approved, reason = null) {
      appendWal('GATE_RESOLVED', { jobId, gateId, approved: Boolean(approved), reason });
    },
    recordLeaseAcquired(jobId, leaseId, fencingToken) {
      appendWal('LEASE_ACQUIRED', { jobId, leaseId, fencingToken });
    },
    recordStepStarted(jobId, stepIndex, op, mutating = true) {
      appendWal('STEP_STARTED', { jobId, stepIndex, op, mutating: Boolean(mutating) });
    },
    recordStepCommitted(jobId, stepIndex, completedSteps) {
      const job = jobs.get(jobId);
      if (job) {
        job.completedSteps = completedSteps;
        job.updatedAt = Date.now();
      }
      appendWal('STEP_COMMITTED', { jobId, stepIndex, completedSteps });
    },
    recordLeaseReleased(jobId, leaseId) {
      appendWal('LEASE_RELEASED', { jobId, leaseId });
    },
    finishJob(jobId, state, { reason = null, completedSteps = undefined } = {}) {
      const job = jobs.get(jobId);
      if (!job) return null;
      job.state = state;
      job.reason = reason;
      if (typeof completedSteps === 'number') job.completedSteps = completedSteps;
      job.updatedAt = Date.now();
      appendWal('JOB_FINISHED', { jobId, state, reason, completedSteps: job.completedSteps });
      return { ...job };
    }
  };
}
