import { describe, expect, it } from "vitest";
import {
  parseCsvList,
  soulInPrefixes,
  constrainSoulPrefix,
  evictionCandidates,
  storageCeiling,
  originAllowed,
  requestAllowed,
  OWN_PEER_REPO,
  OWN_PEER_HINT,
} from "../src/worker.js";

const ORIGINS = "https://ankushkun.com,https://www.ankushkun.com,https://gun.ankush.one";

function req(url, headers = {}) {
  return new Request(url, { headers });
}

describe("peer allowlist", () => {
  it("parses comma-separated env values", () => {
    expect(parseCsvList(" ankush-one , ")).toEqual(["ankush-one"]);
    expect(parseCsvList("")).toEqual([]);
    expect(parseCsvList(undefined)).toEqual([]);
  });

  it("allows only the site root and souls under it", () => {
    const prefixes = ["ankush-one"];
    expect(soulInPrefixes("ankush-one", prefixes)).toBe(true);
    expect(soulInPrefixes("ankush-one/apps/irc/general/messages", prefixes)).toBe(true);
    expect(soulInPrefixes("ankush-one/live/paint/presence", prefixes)).toBe(true);
    expect(soulInPrefixes("ankush-one-extra", prefixes)).toBe(false);
    expect(soulInPrefixes("school_loop_v2_secret_2026_room", prefixes)).toBe(false);
    expect(soulInPrefixes("school_loop_v2_secret_2026_room/p", prefixes)).toBe(false);
    expect(soulInPrefixes("~@guest", prefixes)).toBe(false);
    expect(soulInPrefixes("auto-linkedin", prefixes)).toBe(false);
  });

  it("leaves the peer open when no origins are configured", () => {
    expect(originAllowed(req("https://gun.ankush.one/gun"), [])).toBe(true);
    expect(requestAllowed(req("https://gun.ankush.one/gun"), {})).toBe(true);
  });

  it("accepts the site and the explorer, and refuses everyone else", () => {
    const allowed = parseCsvList(ORIGINS);
    const env = { ALLOWED_ORIGINS: ORIGINS };
    expect(originAllowed(req("https://gun.ankush.one/gun", { origin: "https://ankushkun.com" }), allowed)).toBe(true);
    expect(originAllowed(req("https://gun.ankush.one/gun", { origin: "https://gun.ankush.one" }), allowed)).toBe(true);
    expect(requestAllowed(req("https://gun.ankush.one/gun", { origin: "https://school.example" }), env)).toBe(false);
    expect(requestAllowed(req("https://gun.ankush.one/gun"), env)).toBe(false);
    expect(requestAllowed(req("https://gun.ankush.one/gun", { origin: "http://localhost:8787" }), env)).toBe(false);
    expect(requestAllowed(req("https://gun.ankush.one/api/stats", { "sec-fetch-site": "same-origin" }), env)).toBe(true);
    expect(requestAllowed(req("https://gun.ankush.one/api/stats", { "sec-fetch-site": "cross-site" }), env)).toBe(false);
  });

  it("exempts the local worker and a bearer token, not a localhost page on production", () => {
    const env = { ALLOWED_ORIGINS: ORIGINS, PEERS_EDIT_TOKEN: "secret" };
    expect(requestAllowed(req("http://127.0.0.1:8787/gun"), env)).toBe(true);
    expect(requestAllowed(req("http://localhost:8787/api/stats", { origin: "http://localhost:8787" }), env)).toBe(true);
    expect(requestAllowed(req("https://gun.ankush.one/api/storage/purge", { authorization: "Bearer secret" }), env)).toBe(true);
    expect(requestAllowed(req("https://gun.ankush.one/gun", { authorization: "Bearer wrong" }), env)).toBe(false);
  });

  it("tells blocked clients where to host their own peer", () => {
    expect(OWN_PEER_REPO).toBe("https://github.com/ankushKun/gun");
    expect(OWN_PEER_HINT).toContain(OWN_PEER_REPO);
    expect(OWN_PEER_HINT.length).toBeLessThan(123);
  });

  it("narrows soul listings onto the write prefix", () => {
    expect(constrainSoulPrefix("", ["ankush-one"])).toEqual({ prefix: "ankush-one", empty: false });
    expect(constrainSoulPrefix("ankush-one/apps", ["ankush-one"])).toEqual({ prefix: "ankush-one/apps", empty: false });
    expect(constrainSoulPrefix("school_loop_v2_secret_2026_room", ["ankush-one"]).empty).toBe(true);
    expect(constrainSoulPrefix("", [])).toEqual({ prefix: "", empty: false });
  });
});

describe("public relay", () => {
  const env = { ALLOWED_ORIGINS: "*" };

  it("accepts a browser from any site and refuses clients with no Origin", () => {
    expect(originAllowed(req("https://gun.ankush.one/gun", { origin: "https://someone.example" }), ["*"])).toBe(true);
    expect(originAllowed(req("https://gun.ankush.one/gun"), ["*"])).toBe(false);
    expect(requestAllowed(req("https://gun.ankush.one/gun", { origin: "https://someone.example" }), env)).toBe(true);
    expect(requestAllowed(req("https://gun.ankush.one/gun"), env)).toBe(false);
    expect(requestAllowed(req("https://gun.ankush.one/api/stats", { "sec-fetch-site": "same-origin" }), env)).toBe(true);
  });

  it("stops other people's writes at the first budget stage and the site's at writes-paused", () => {
    const prefixes = ["ankush-one"];
    expect(storageCeiling("write", "someone/app/messages", prefixes)).toBe(1);
    expect(storageCeiling("write", "ankush-one/apps/irc/general/messages", prefixes)).toBe(2);
    expect(storageCeiling("write", "someone/app/messages", [])).toBe(2);
    expect(storageCeiling("read", "someone/app/messages", prefixes)).toBe(3);
  });

  it("never evicts protected souls", () => {
    const rows = [
      { soul: "ankush-one/apps/paint/d-2026-10-12/strokes", bytes: 10 },
      { soul: "someone/old", bytes: 20 },
      { soul: "ankush-one", bytes: 5 },
      { soul: "ankush-one-extra", bytes: 7 },
    ];
    expect(evictionCandidates(rows, ["ankush-one"]).map((r) => r.soul)).toEqual(["someone/old", "ankush-one-extra"]);
    expect(evictionCandidates(rows, [])).toHaveLength(4);
  });
});
