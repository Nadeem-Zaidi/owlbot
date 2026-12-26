// Agent/MCP/BYOK URLs: nothing on this server's own network is reachable,
// however the address is spelled, and DNS can't switch it after the check.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertPublicUrl, guardedLookup, isPrivateAddress } from "../../src/service/agents/url_guard";

describe("isPrivateAddress", () => {
    it("blocks IPv4 private, loopback and metadata ranges", () => {
        for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1"]) {
            assert.equal(isPrivateAddress(ip), true, ip);
        }
    });
    it("blocks IPv6 forms that carry a private IPv4 address", () => {
        for (const ip of ["::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "::ffff:7f00:1", "::169.254.169.254", "::a9fe:a9fe",
            "64:ff9b::a9fe:a9fe", "64:ff9b::169.254.169.254", "2002:a9fe:a9fe::1", "::ffff:0:7f00:1"]) {
            assert.equal(isPrivateAddress(ip), true, ip);
        }
    });
    it("blocks IPv6 loopback, local and special ranges", () => {
        for (const ip of ["::", "::1", "0:0:0:0:0:0:0:1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%eth0", "ff02::1", "2001:db8::1", "2001:0:4136::1"]) {
            assert.equal(isPrivateAddress(ip), true, ip);
        }
    });
    it("allows public addresses", () => {
        for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2a00:1450:4001::200e", "::ffff:8.8.8.8", "64:ff9b::808:808"]) {
            assert.equal(isPrivateAddress(ip), false, ip);
        }
    });
});

describe("assertPublicUrl", () => {
    it("refuses the bracketed IPv6 spellings of the metadata service", async () => {
        for (const u of ["http://[::ffff:169.254.169.254]/latest/meta-data/", "http://[::ffff:127.0.0.1]:5432/", "http://[::169.254.169.254]/", "http://[64:ff9b::a9fe:a9fe]/"]) {
            await assert.rejects(assertPublicUrl(u), /aren't allowed/, u);
        }
    });
    it("accepts a public literal address", async () => {
        assert.equal((await assertPublicUrl("https://[2606:4700:4700::1111]/")).hostname, "[2606:4700:4700::1111]");
    });
});

describe("connect-time lookup", () => {
    it("refuses a name that resolves to a private address", async () => {
        const err = await new Promise<any>((resolve) => guardedLookup("localhost", {}, (e: any) => resolve(e)));
        assert.equal(err?.code, "EPRIVATEADDR");
    });
});
