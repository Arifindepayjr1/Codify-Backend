import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { ConfigService } from "@nestjs/config";
import { expandEscapes, RemoteRunnerClient } from "./remote-runner.client";

describe("RemoteRunnerClient", () => {
    let server: Server;
    let received: { auth?: string; body?: any };
    let reply: { status: number; body: unknown };

    const client = () => new RemoteRunnerClient(new ConfigService({
        CODE_RUNNER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        CODE_RUNNER_TOKEN: "secret",
    }));

    beforeEach(async () => {
        received = {};
        server = createServer(async (req, res) => {
            if (req.url === "/health") return res.end("{}");
            let raw = "";
            for await (const chunk of req) raw += chunk;
            received = { auth: req.headers.authorization, body: JSON.parse(raw) };
            res.statusCode = reply.status;
            res.end(JSON.stringify(reply.body));
        });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    });

    afterEach(() => new Promise(resolve => server.close(resolve)));

    it("sends the token and expanded inputs, and returns the results", async () => {
        const results = [{ status: "success", output: "7" }];
        reply = { status: 200, body: { results } };

        await expect(client().execute("c", "code", ["3\\n4"], 5000)).resolves.toEqual(results);
        expect(received.auth).toBe("Bearer secret");
        expect(received.body).toEqual({ language: "c", code: "code", inputs: ["3\n4"], timeoutMs: 5000 });
    });

    it("fails the job when the runner rejects it or breaks", async () => {
        reply = { status: 401, body: {} };
        await expect(client().execute("c", "code", [""], 5000)).rejects.toThrow("401");

        reply = { status: 200, body: { results: [{ status: "internal_error", output: "boom" }] } };
        await expect(client().execute("c", "code", [""], 5000)).rejects.toThrow("boom");
    });

    it("expands only the escapes it supports", () => {
        expect(expandEscapes("1\\t2\\n3")).toBe("1\t2\n3");
        expect(expandEscapes("a\\\\nb")).toBe("a\\nb");
        expect(expandEscapes("50%\\x")).toBe("50%\\x");
    });
});
