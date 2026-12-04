// One of the person's own signed-in sessions (yourphr#814): GET /secure/account/sessions. The server keeps a
// record per session, so each can be ended on its own. Deliberately carries no IP address or user-agent.
export interface AccountSession {
  id: string
  // ISO 8601 instants
  created_at: string
  last_seen_at: string
  expires_at: string
  // True for the session this request came in on
  current: boolean
}
