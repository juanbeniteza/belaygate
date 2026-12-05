---
"belaygate": patch
---

- `belaygate init` works in the Docker image: it listens on all of the container's interfaces, keeps state in the image's volume, asks for the Docker host's address for the connect commands, and prints the `docker run` command. The image has a `belaygate` command, so `docker exec belaygate belaygate pending` works.
- `belaygate init` describes the starter policy accurately (what runs without asking and what waits for approval).
