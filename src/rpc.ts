import { Rpc } from '@opencode/plugin/rpc'

const emptyObject = {
  type: 'object',
  additionalProperties: false,
} as const

export const ManagerConnection = Rpc.define({
  id: 'osbplugin',
  methods: {
    status: {
      input: emptyObject,
      output: {
        type: 'object',
        properties: {
          state: {
            type: 'string',
            enum: [
              'unconfigured',
              'unauthenticated',
              'pending',
              'connecting',
              'connected',
              'standby',
              'error',
            ],
          },
          host: { type: 'string' },
          message: { type: 'string' },
          verificationUri: { type: 'string' },
          userCode: { type: 'string' },
          expiresAt: { type: 'number' },
        },
        required: ['state'],
        additionalProperties: false,
      },
    },
    authorize: {
      input: emptyObject,
      output: {
        type: 'object',
        properties: {
          verificationUri: { type: 'string' },
          userCode: { type: 'string' },
          expiresAt: { type: 'number' },
        },
        required: ['verificationUri', 'userCode', 'expiresAt'],
        additionalProperties: false,
      },
      errors: {
        unavailable: {
          type: 'object',
          properties: { reason: { type: 'string' } },
          required: ['reason'],
          additionalProperties: false,
        },
      },
    },
  },
  events: {
    changed: {
      schema: emptyObject,
    },
  },
})

export type ConnectionStatus = {
  /** `standby`: another OpenCode process on this computer holds the connection. */
  state:
    | 'unconfigured'
    | 'unauthenticated'
    | 'pending'
    | 'connecting'
    | 'connected'
    | 'standby'
    | 'error'
  host?: string
  message?: string
  verificationUri?: string
  userCode?: string
  expiresAt?: number
}

export type AuthorizationPrompt = {
  verificationUri: string
  userCode: string
  expiresAt: number
}
