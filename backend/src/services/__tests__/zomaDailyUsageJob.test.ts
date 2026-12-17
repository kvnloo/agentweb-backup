jest.mock("../zomaDailyUsage", () => {
  const actual = jest.requireActual("../zomaDailyUsage");
  return { ...actual, claimUsageDay: jest.fn(), finishUsageDay: jest.fn(), reportZomaDailyUsage: jest.fn() };
});
jest.mock("../signupAttributionCsuite", () => ({
  csuiteSink: { name: "csuite", usage: jest.fn(), usageReady: jest.fn(), usageDone: jest.fn() },
}));

import { recordPreviousDayKeyUsage } from "../signupAttributionService";
import { claimUsageDay, finishUsageDay, reportZomaDailyUsage } from "../zomaDailyUsage";
import { csuiteSink } from "../signupAttributionCsuite";

const claim = claimUsageDay as jest.Mock;
const finish = finishUsageDay as jest.Mock;
const report = reportZomaDailyUsage as jest.Mock;
const ready = (csuiteSink as any).usageReady as jest.Mock;
const done = (csuiteSink as any).usageDone as jest.Mock;
const at = (iso: string) => new Date(iso);

describe("the daily key-usage job", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.SIGNUP_ATTRIBUTION_ENABLED;
    ready.mockResolvedValue(true);
    claim.mockResolvedValue("token");
    finish.mockResolvedValue(undefined);
    report.mockResolvedValue(3);
    done.mockResolvedValue(undefined);
  });

  it("does nothing outside the window after 00:05 UTC, and nothing without the secrets (no claim, no read)", async () => {
    expect(await recordPreviousDayKeyUsage(at("2027-03-01T12:00:00Z"))).toBe("not_due");
    ready.mockResolvedValueOnce(false);
    expect(await recordPreviousDayKeyUsage(at("2027-03-02T00:10:00Z"))).toBe("not_ready");
    expect(claim).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("queues, sends, marks the day delivered, and does not run it again on later checks", async () => {
    expect(await recordPreviousDayKeyUsage(at("2027-03-03T00:06:00Z"))).toBe("done");
    expect(claim).toHaveBeenCalledWith("2027-03-02", Date.parse("2027-03-03T00:06:00Z"));
    expect(report).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith("2027-03-02", "token");
    expect(await recordPreviousDayKeyUsage(at("2027-03-03T00:21:00Z"))).toBe("settled");
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("a day with no usage is delivered without a send", async () => {
    report.mockResolvedValue(0);
    expect(await recordPreviousDayKeyUsage(at("2027-03-04T00:06:00Z"))).toBe("done");
    expect(done).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledTimes(1);
  });

  it("an instance that does not win the claim reports nothing, and asks again at the next check (the holder may fail)", async () => {
    claim.mockResolvedValue(null);
    expect(await recordPreviousDayKeyUsage(at("2027-03-05T00:06:00Z"))).toBe("claimed_elsewhere");
    expect(await recordPreviousDayKeyUsage(at("2027-03-05T00:21:00Z"))).toBe("claimed_elsewhere");
    expect(claim).toHaveBeenCalledTimes(2);
    expect(report).not.toHaveBeenCalled();
  });

  it("a platform that does not take the rows is a failure: the day is not marked delivered, and the retry sends the rows again WITHOUT queueing them twice", async () => {
    done.mockRejectedValueOnce(new Error("Usage not delivered"));
    await expect(recordPreviousDayKeyUsage(at("2027-03-07T00:06:00Z"))).rejects.toThrow("Usage not delivered");
    expect(finish).not.toHaveBeenCalled();
    expect(await recordPreviousDayKeyUsage(at("2027-03-07T00:21:00Z"))).toBe("done");
    expect(report).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenCalledTimes(1);
  });

  it("when the kit lost the queued rows the retry queues them again", async () => {
    done.mockRejectedValueOnce(Object.assign(new Error("Usage rows were lost (the kit restarted)"), { requeue: true }));
    await expect(recordPreviousDayKeyUsage(at("2027-03-08T00:06:00Z"))).rejects.toThrow("lost");
    expect(await recordPreviousDayKeyUsage(at("2027-03-08T00:21:00Z"))).toBe("done");
    expect(report).toHaveBeenCalledTimes(2);
  });

  it("a failed read of the day is retried at the next check", async () => {
    report.mockRejectedValueOnce(new Error("read failed"));
    await expect(recordPreviousDayKeyUsage(at("2027-03-10T00:06:00Z"))).rejects.toThrow("read failed");
    expect(await recordPreviousDayKeyUsage(at("2027-03-10T00:21:00Z"))).toBe("done");
    expect(report).toHaveBeenCalledTimes(2);
  });

  it("marking the day delivered is tried a few times; a failure that stays is only said (by error name), and this instance does not send the rows again", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    finish.mockRejectedValueOnce(new Error("blip")).mockResolvedValueOnce(undefined);
    expect(await recordPreviousDayKeyUsage(at("2027-03-11T00:06:00Z"))).toBe("done");
    expect(finish).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
    finish.mockReset().mockRejectedValue(Object.assign(new Error("secret detail"), { name: "ConditionalCheckFailedException" }));
    expect(await recordPreviousDayKeyUsage(at("2027-03-12T00:06:00Z"))).toBe("done");
    expect(finish).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[0].join(" ")).toContain("ConditionalCheckFailedException");
    expect(warn.mock.calls[0].join(" ")).not.toContain("secret detail");
    expect(await recordPreviousDayKeyUsage(at("2027-03-12T00:21:00Z"))).toBe("settled");
    warn.mockRestore();
  });

  it("is off with the kill switch", async () => {
    process.env.SIGNUP_ATTRIBUTION_ENABLED = "false";
    expect(await recordPreviousDayKeyUsage(at("2027-03-14T00:06:00Z"))).toBe("not_ready");
    expect(claim).not.toHaveBeenCalled();
  });
});
