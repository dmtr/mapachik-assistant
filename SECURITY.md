# Security

Mapachik is an experimental assistant for a single owner on a trusted host.
Only the latest main branch is maintained.

## Reporting a vulnerability

Use GitHub's **Security → Report a vulnerability** if available. Otherwise,
open an issue requesting a private contact channel without sharing sensitive
details. Never post credentials, invitation links, chat databases, or raw logs.

## Operating safely

- Keep the SimpleX CLI WebSocket bound to loopback on port 5225. It can
  control the profile. Other local processes can reach it. Do not expose it
  through a proxy, port forwarding, or an untrusted multi-user host.
- Use one dedicated profile and verify both numeric IDs with a message from
  your own direct contact before enabling automation. Local terminal access
  is trusted too. Do not reuse a state directory for a different owner.
- Keep state outside the checkout. Use mode 0700 on the home directory and
  0600 on private files. SQLite history, scheduled results, transcripts and
  logs can contain plaintext. Protect backups as carefully as live state.
- The configured model receives prompt content. With OpenAI this leaves the
  machine. A local chat model does not change how Pi workers access models.
- Start with no projects. Workers can change files and run code in a project.
  Bubblewrap limits filesystem access, not network access. Workers can reach
  local services and receive configured OpenAI and Anthropic keys. Use trusted
  checkouts, least-privilege credentials and a separate host for risky work.
- Review scheduled actions and uncertain outcomes before repeating them.
  Notification retries can duplicate messages.
