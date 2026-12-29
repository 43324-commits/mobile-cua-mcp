/**
 * Frozen 5-tool MCP schemas (all strict additionalProperties: false).
 */

export const MOBILE_TOOL_SCHEMAS = Object.freeze([
  {
    name: 'mobile_devices',
    role: 'control',
    readOnly: true,
    description: 'List configured Android/iOS device aliases, online state, capability levels, and active security guard mode (never exposes raw serial/UDID).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refresh: { type: 'boolean', description: 'Re-probe device capabilities before returning.' }
      }
    }
  },
  {
    name: 'mobile_observe',
    role: 'perception',
    readOnly: true,
    description: 'Observe screen inside isolated worker (digest/locate/assert). Returns opaque frameRef and normalized coordinates only; raw PNG and OCR text never leave the worker.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['device', 'mode'],
      properties: {
        device: { type: 'string', minLength: 1, maxLength: 32 },
        mode: { type: 'string', enum: ['digest', 'locate', 'assert'] },
        target: {
          type: 'object',
          additionalProperties: false,
          properties: {
            label: { type: 'string', maxLength: 80 },
            resourceId: { type: 'string', maxLength: 120 }
          }
        },
        timeoutMs: { type: 'integer', minimum: 500, maximum: 10000 }
      }
    }
  },
  {
    name: 'mobile_action',
    role: 'control',
    readOnly: false,
    description: 'Submit constrained mobile action plan (launch, ui_batch, or clipboard_from_file). Enforces policy, lease fencing, and Decision Gate approval; returns jobId asynchronously.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['device', 'idempotencyKey', 'plan'],
      properties: {
        device: { type: 'string', minLength: 1, maxLength: 32 },
        idempotencyKey: { type: 'string', minLength: 3, maxLength: 80 },
        gateId: { type: 'string', minLength: 4, maxLength: 64 },
        plan: {
          type: 'object',
          required: ['kind'],
          properties: {
            kind: { type: 'string', enum: ['launch', 'ui_batch', 'clipboard_from_file'] },
            app: { type: 'string', maxLength: 128 },
            frameRef: { type: 'string', maxLength: 64 },
            fileRef: { type: 'string', maxLength: 64 },
            maxBytes: { type: 'integer', minimum: 1, maximum: 4096 },
            maxDurationMs: { type: 'integer', minimum: 1000, maximum: 30000 },
            steps: {
              type: 'array',
              minItems: 1,
              maxItems: 12,
              items: { type: 'object' }
            }
          }
        }
      }
    }
  },
  {
    name: 'mobile_status',
    role: 'control',
    readOnly: true,
    description: 'Query status of a submitted mobile job (state, completedSteps, totalSteps, gateId, reason).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', minLength: 3, maxLength: 64 }
      }
    }
  },
  {
    name: 'mobile_stop',
    role: 'control',
    readOnly: false,
    description: 'Cancel your own queued/running mobile job and stop pending steps.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', minLength: 3, maxLength: 64 }
      }
    }
  }
]);

export function getToolsForRole(role = 'all') {
  if (role === 'control') {
    return MOBILE_TOOL_SCHEMAS.filter(t => t.role === 'control');
  }
  if (role === 'perception') {
    return MOBILE_TOOL_SCHEMAS.filter(t => t.role === 'perception');
  }
  return [...MOBILE_TOOL_SCHEMAS];
}
