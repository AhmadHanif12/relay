/** What the band above the prompt shows. */
export type RelayAsk = { id: string; tool: string }

declare module 'claude-code' {
  interface PluginState {
    'relay-bridge': {
      /** Approvals and finished turns go to the phone even for prompts typed here. */
      away: boolean
      /** A permission prompt waiting on the phone right now. */
      asking: RelayAsk | null
      /** Relay answers on this computer. */
      connected: boolean
    }
  }
}
