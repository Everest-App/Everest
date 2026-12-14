import { 
    RuntimeTestAssertion, 
    RuntimeRunnerItemResult,
    ScriptLevel
} from '@everest/core';

export interface RecordedAssertion extends RuntimeTestAssertion {
    level: ScriptLevel;
    timestamp: number;
}

export class TestResultEngine {
    // Ordered list of all execution results
    private results: RuntimeRunnerItemResult[] = [];

    public recordResult(result: RuntimeRunnerItemResult) {
        this.results.push(result);
    }

    public getAllResults(): RuntimeRunnerItemResult[] {
        return this.results;
    }

    public getSummary() {
        let totalRequests = this.results.length;
        let totalAssertions = 0;
        let passedAssertions = 0;
        let failedAssertions = 0;
        let totalDurationMs = 0;
        let totalResponseTimeMs = 0;

        for (const res of this.results) {
            totalAssertions += res.testSummary.total;
            passedAssertions += res.testSummary.passed;
            failedAssertions += res.testSummary.failed;
            totalDurationMs += res.timing.totalMs;
            if (res.response?.time) {
                totalResponseTimeMs += res.response.time;
            }
        }

        return {
            totalRequests,
            totalAssertions,
            passedAssertions,
            failedAssertions,
            totalDurationMs,
            avgResponseTimeMs: totalRequests > 0 ? totalResponseTimeMs / totalRequests : 0
        };
    }
    
    public clear() {
        this.results = [];
    }
}
