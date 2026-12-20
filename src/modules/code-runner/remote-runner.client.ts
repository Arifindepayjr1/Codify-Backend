import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

export interface RemoteRunResult {
    status: "success" | "compile_error" | "runtime_error" | "timeout" | "output_limit" | "internal_error";
    output: string;
}

const WAKE_TIMEOUT_MS = 120_000;
const WAKE_RETRY_MS = 3_000;
const EXECUTE_TIMEOUT_MS = 280_000;

/** Runs code on the code-runner/service container, for hosts without a Docker daemon. */
@Injectable()
export class RemoteRunnerClient {
    constructor(private configService: ConfigService) { }

    get enabled(): boolean {
        return Boolean(this.configService.get("CODE_RUNNER_URL"));
    }

    /** Compiles once, then runs the program for each input. */
    async execute(language: string, code: string, inputs: string[], timeoutMs: number): Promise<RemoteRunResult[]> {
        await this.waitUntilAwake();

        const response = await fetch(this.url("/execute"), {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${this.configService.get("CODE_RUNNER_TOKEN")}`,
            },
            body: JSON.stringify({ language, code, inputs: inputs.map(expandEscapes), timeoutMs }),
            signal: AbortSignal.timeout(EXECUTE_TIMEOUT_MS),
        });

        if (!response.ok) {
            throw new Error(`Code runner responded with ${response.status}`);
        }

        const { results } = await response.json() as { results: RemoteRunResult[] };
        const failure = results.find(r => r.status === "internal_error");
        if (failure) {
            throw new Error(`Code runner failed: ${failure.output}`);
        }
        return results;
    }

    /** Free hosting plans stop idle services, and starting one can take a minute. */
    private async waitUntilAwake(): Promise<void> {
        const deadline = Date.now() + WAKE_TIMEOUT_MS;
        while (Date.now() < deadline) {
            try {
                const response = await fetch(this.url("/health"), { signal: AbortSignal.timeout(60_000) });
                if (response.ok) return;
            } catch { }
            await new Promise(resolve => setTimeout(resolve, WAKE_RETRY_MS));
        }
        throw new Error("Code runner is unavailable");
    }

    private url(path: string): string {
        return new URL(path, this.configService.get<string>("CODE_RUNNER_URL")).toString();
    }
}

/** Local Docker mode pipes input through printf, so "\n" and "\t" must work here too. */
export function expandEscapes(input: string): string {
    return input.replace(/\\([nt\\])/g, (_, c: string) => ({ n: "\n", t: "\t" })[c] ?? "\\");
}
