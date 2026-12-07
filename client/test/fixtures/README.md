# Test-only TLS identity

`lan-test-cert.pem` and `lan-test-key.pem` are a deliberately public, disposable
test identity used only by local TLS boundary tests. They are not a user, signing
or production credential. Release staging does not include this directory.

Real LAN identities are generated in the user's private data directory and must
never be copied here or committed.
