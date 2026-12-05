# belaygate

An [MCP](https://modelcontextprotocol.io) gateway that lets AI agents operate Proxmox VE
under a written policy: deny by default, protected guests, human approval out of band,
snapshot before change, and a hash-chained audit log.

```sh
npx belaygate dev    # try it against a built-in fake cluster
```

Run it for real as a systemd service with the
[installer](https://github.com/juanbeniteza/belaygate/blob/main/install.sh), or as a container:
`ghcr.io/juanbeniteza/belaygate` (amd64 and arm64).

- [Getting started](https://github.com/juanbeniteza/belaygate/blob/main/docs/getting-started.md)
- [Running the gateway](https://github.com/juanbeniteza/belaygate/blob/main/docs/server.md)
- [Install in an LXC container](https://github.com/juanbeniteza/belaygate/blob/main/docs/install.md)
- [Policy reference](https://github.com/juanbeniteza/belaygate/blob/main/docs/policy.md)

Apache-2.0
