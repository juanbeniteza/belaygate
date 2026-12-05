---

## "belaygate": patch

Add the `admin_socket` config option and explain, instead of failing with EINVAL, when the
admin socket path is longer than unix sockets allow. The socket is now created owner-only.
