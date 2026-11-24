/**
 * The browser fence: which HTTP requests may reach the hub routes.
 *
 * It is a DNS-rebinding / cross-site defense, not authentication, so these
 * tests pin the trust decision itself: loopback or a configured authority, no
 * cross-site marker, and a same-origin `Origin` when one is present.
 */
import { describe, expect, it } from "vitest";
import { isLoopbackHostname, isTrustedApiRequest } from "../src/fence.ts";

const request = (headers: Record<string, string>): { headers: Record<string, string> } => ({
  headers,
});

describe("isLoopbackHostname", () => {
  it("accepts localhost, IPv6 loopback and a 127.0.0.0/8 address", () => {
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("127.15.2.9")).toBe(true);
  });

  it("rejects a routable address and a localhost-lookalike name", () => {
    expect(isLoopbackHostname("10.0.0.4")).toBe(false);
    expect(isLoopbackHostname("localhost.example.com")).toBe(false);
    expect(isLoopbackHostname("128.0.0.1")).toBe(false);
  });
});

describe("isTrustedApiRequest", () => {
  it("trusts a loopback Host with no cross-site markers", () => {
    expect(isTrustedApiRequest(request({ host: "127.0.0.1:3080" }), [])).toBe(true);
    expect(isTrustedApiRequest(request({ host: "localhost:3080" }), [])).toBe(true);
  });

  it("trusts a configured non-loopback authority", () => {
    const trusted = ["dsh.example.com"];
    expect(isTrustedApiRequest(request({ host: "dsh.example.com" }), trusted)).toBe(true);
    expect(isTrustedApiRequest(request({ host: "dsh.example.com" }), [])).toBe(false);
  });

  it("compares a configured port when the entry names one", () => {
    const trusted = ["dsh.example.com:8443"];
    expect(isTrustedApiRequest(request({ host: "dsh.example.com:8443" }), trusted)).toBe(true);
    expect(isTrustedApiRequest(request({ host: "dsh.example.com:9000" }), trusted)).toBe(false);
  });

  it("refuses a cross-site request even on loopback", () => {
    expect(
      isTrustedApiRequest(request({ host: "127.0.0.1:3080", "sec-fetch-site": "cross-site" }), []),
    ).toBe(false);
  });

  it("requires a same-origin Origin when the browser sends one", () => {
    expect(
      isTrustedApiRequest(request({ host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" }), []),
    ).toBe(true);
    expect(
      isTrustedApiRequest(request({ host: "127.0.0.1:3080", origin: "http://127.0.0.1:3099" }), []),
    ).toBe(false);
    expect(isTrustedApiRequest(request({ host: "127.0.0.1:3080", origin: "not a url" }), [])).toBe(
      false,
    );
  });

  it("refuses a request without a Host", () => {
    expect(isTrustedApiRequest(request({}), [])).toBe(false);
    expect(isTrustedApiRequest(request({ host: "not a host" }), [])).toBe(false);
  });
});
