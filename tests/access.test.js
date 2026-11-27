import { describe, expect, it } from "vitest";
import {
  parseCsvList,
  soulInPrefixes,
  constrainSoulPrefix,
  originAllowed,
  requestAllowed,
  OWN_PEER_REPO,
  OWN_PEER_HINT,
} from "../src/worker.js";

const ORIGINS = "https://ankush.one,https://www.ankush.one,https://gun.ankush.one";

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
    expect(originAllowed(req("https://gun.ankush.one/gun", { origin: "https://ankush.one" }), allowed)).toBe(true);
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
