---
section: Fixed
---
- **A command-line client that uses a metadata document can sign in on a run-time port.** A document listing `http://localhost/callback` or `http://127.0.0.1/callback` was refused (`redirect-uri-not-registered`) when the client presented the same address with a port (RFC 8252 section 7.3). Document clients now follow the same loopback rule as registered clients: any port, everything else equal. A document's URIs are never treated as `*` patterns.
