import { describe, expect, it } from "vitest";
import { remoteRepository } from "../src/remote";

describe("remoteRepository", () => {
  it.each([
    ["https://github.com/acme/infra.git", { host: "github.com", web: "https://github.com", path: "acme/infra", forge: "github" }],
    ["git@gitlab.example.com:platform/net/infra.git", { host: "gitlab.example.com", web: "https://gitlab.example.com", path: "platform/net/infra", forge: "gitlab" }],
    ["gitlab.com:acme/infra", { host: "gitlab.com", web: "https://gitlab.com", path: "acme/infra", forge: "gitlab" }],
    // An ssh port is not the web address's.
    ["ssh://git@myforgejo.lan:2222/acme/edge.git\n", { host: "myforgejo.lan", web: "https://myforgejo.lan", path: "acme/edge", forge: "forgejo" }],
    ["http://user:tok@localhost:3300/a/b.git", { host: "localhost:3300", web: "http://localhost:3300", path: "a/b" }],
    ["/srv/git/infra.git", undefined],
    ["", undefined],
  ])("reads %s", (url, at) => {
    expect(remoteRepository(url)).toEqual(at);
  });
});
