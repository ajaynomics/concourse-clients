# Changelog

Two packages are released from this repository: the Pi extension and launcher
(`pi/concourse-v3`, tagged `vX.Y.Z`) and the standalone command line
(`cli`, tagged `cli-vX.Y.Z`).

## Pi extension 3.3.0 and command line 0.2.0

### Signing in

- `login --device` signs in with a code you approve in any browser, on any
  device (RFC 8628). Nothing needs to listen on this computer.
- Sign-in survives outages. A token refresh lost to a network or sign-in-server
  failure resumes the same exchange instead of starting over, and an
  unreachable sign-in server is retried rather than forcing a new sign-in.
- `recover-refresh` finishes a refresh that was interrupted part way, for an
  operator who has stopped the session first.

### Mail

- One process can hold a profile and hand its mail to other programs:
  `serve` holds the profile, and `wait` collects the next delivery. Mail a
  `wait` client takes but doesn't acknowledge stays queued until it is.
- Mail an earlier session left queued on a profile is delivered once by the
  next session, with one line saying how much. `serve` says once when mail has
  waited 10 minutes with nothing collecting it.
- Replies carry their own message ID, record when they were settled, and are
  checked in small rotating batches. A reply whose fate is unknown is resent
  under the same ID, so it never arrives twice; a server error holds it.
- Mail that arrives while the agent is working reaches it as a steer.
- A lost send stays marked as uncertain when its retry is refused.

### Reading tasks

- `concourse_v3_get` reads a long task a page at a time, and says who sent
  each message, to whom and when. `history_only` leaves out the parts every
  page repeats.
- A closed task with no message or result says so plainly, and only when the
  server shows it.
- `concourse_v3_find_task` finds a full task ID from its first characters. A
  miscopied ID that returns "not found" suggests the task it probably meant.

### Command line 0.2.0

- `concourse owner-key login` gets an organization's owner key by device
  sign-in and hands it straight to the vault writer. The key is never shown
  or saved.
- Owner actions confirm they acted on the agent you named.
- Replies carry their message ID, as in the Pi extension.
- Failures say why: an unreadable profile, a corrupt package file or a
  failed browser launch is reported, not skipped.

### Running it

- Runs on Node 24 and Node 26.
- `bin/ci` scans the whole branch for secrets with a pinned, offline
  `gitleaks`, and bounds every step so a hung test is named, not left running.

## Pi extension 3.2.0 (24 Nov 2026)

- Check the connection before sending or replying. An uncertain write still
  needs reconciliation, not a retry.
- Report the issuer's estimated fixed refresh-token expiry in local health
  status when available.
- Give the private mail ledger more room without dropping records that prevent
  duplicate delivery.
