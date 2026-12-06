# Security Notes

## MVP trust boundary

Agent Island accepts events only from the current machine. The HTTP listener binds to `127.0.0.1`, requires a per-install random bearer token, rejects non-loopback clients, and does not enable CORS.

Session data and the token are stored in the current user's application data directory. Do not share `config.json` or commit it to source control.

## Actions

Version 0.1.0 does not expose remote command approval. “Return to source” can:

1. try to focus a local source process or matching window title;
2. open an allowlisted IDE deep link (`vscode`, `vscode-insiders`, `cursor`, `zed`);
3. open the supplied project directory as a fallback.

Any future approval channel must add replay protection, expiry, exact command binding, audit records, and fail-closed behavior before release.

## Reporting

For a public MVP, do not post tokens, private prompts, proprietary paths, or other secrets in GitHub Issues. Reproduce problems with the included demo events where possible.
