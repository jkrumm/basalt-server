# Release tool and public scan

basalt-config 2.1.0 adds two opt-in tools that no preset or doctor runs: `basalt-release`, which previews and cuts the releases of a repo's packages, and `basalt-public-scan`. The scan fails a public repo whose tracked files hold an address, an internal host name, a token or a secret reference.
