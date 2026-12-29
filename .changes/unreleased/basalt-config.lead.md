# Release tool, public scan and changed parts

basalt-config 2.1.0 adds three opt-in tools that no preset or doctor runs: `basalt-release`, which previews and cuts the releases of a repo's packages, `basalt-changed`, which runs only the parts of a repo a change reads, and `basalt-public-scan`. The scan fails a public repo whose tracked files hold an address, an internal host name, a token or a secret reference.
