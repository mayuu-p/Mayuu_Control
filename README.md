# PHANTOM RECOVER

**Your Device. Your Consent. Your Control.**  
Mayuu Control · Personal Device Security & Recovery Platform

## Current architecture

- Frontend: GitHub Pages at `https://mayuu-p.github.io/Mayuu_Control/`
- Authentication: Neon Auth (Managed Better Auth, Supabase-compatible adapter)
- Database: Neon PostgreSQL project `royal-scene-76482234`
- API: Vercel project `mayuu-control-neon-api`
- PHANTOM owner/device API: `/api/phantom`
- Family Guard API: `/api/family`
- Neon Control Centre API: `/api/control-centre`

## Implemented migration work

- Neon Auth owner allowlist and signed JWT verification on the server
- Server-mediated Neon database access; no database password in browser code
- PHANTOM device/browser enrollment, heartbeat, telemetry, location upload, command polling/acknowledgment, revocation and audit actions ported to the Neon API
- Family Guard account profile, one-time pairing codes, child-controlled location consent, location updates, SOS, check-ins and safe-zone creation ported to Neon
- Owner dashboard polls the Neon API for updates; no Supabase Realtime dependency
- Backend health route verifies Neon connectivity without exposing credentials
- Old Supabase migration SQL files are retained under `supabase/migrations` only as historical schema snapshots; they are not runtime dependencies.

## Deployment and secrets

The Vercel backend requires encrypted environment variables:

- `DATABASE_URL` — Neon connection string (already configured)
- `NEON_AUTH_JWKS_URL` — Neon Auth JWKS URL (already configured)
- `DASHBOARD_ORIGIN` — `https://mayuu-p.github.io` (defaults to this value)

The Neon Control Centre route additionally requires `NEON_API_KEY` to be added manually as an encrypted Vercel environment variable. Never commit it to GitHub or place it in browser code.

## Security rules

- Owner authorization is checked server-side against the Neon Auth user and allowlist.
- Device/browser session secrets are stored server-side only as SHA-256 hashes.
- Location sharing is controlled by the child account and can be paused.
- Camera, microphone and screen sharing are not implemented in this browser migration; no covert collection or permission bypass.
- Neon owner connection strings remain on the server. Public Data API access is limited by PostgreSQL grants and RLS policies.

## Current limitations

- Existing Supabase passwords are not transferable; existing users must reset their passwords in Neon Auth.
- PHANTOM and Family Guard API routes are deployed, but authenticated end-to-end tests with the owner and paired child accounts are still required.
- Family Guard browser location depends on browser permission and the page remaining active; reliable background tracking requires a native Android foreground service.
- WebRTC/media signaling, TURN, native Android media capture and push notifications remain unimplemented.

The `supabase/migrations` directory is retained for historical reference and can be archived after the Neon migration is fully validated.
