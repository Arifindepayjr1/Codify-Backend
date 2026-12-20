jest.mock("prisma/prisma.service", () => ({ PrismaService: class { } }), { virtual: true });

import { CodeRunnerService } from "./code-runner.service";

describe("CodeRunnerService job ownership", () => {
    const jobs: any[] = [];
    const queue = {
        addJob: async (_name: string, data: any) => {
            const job = { id: String(jobs.length + 1), data, returnvalue: { stdout: "42" }, getState: async () => "completed" };
            jobs.push(job);
            return job;
        },
        getJob: async (id: string) => jobs.find(job => job.id === id),
    };
    const prisma = { testCase: { findMany: async () => [{ id: 1 }] } };
    const service = new CodeRunnerService(queue as any, prisma as any);

    it.each([
        ["run", () => service.runCode(1, "c", "code")],
        ["test", () => service.runTestCode(1, 5, "code", "c")],
    ])("shows a %s job to its owner only", async (_name, submit) => {
        const { jobId } = await submit();

        await expect(service.getJobStatus(jobId!, 1)).resolves.toMatchObject({ state: "completed", result: { stdout: "42" } });
        await expect(service.getJobStatus(jobId!, 2)).rejects.toThrow("Job Not Found");
    });

    it("hides jobs that do not exist", async () => {
        await expect(service.getJobStatus("999", 1)).rejects.toThrow("Job Not Found");
    });
});
