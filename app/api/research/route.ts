import { NextRequest } from "next/server";
import type { Competitor, ResearchEvent } from "@/lib/types";
import {
  planResearchGoals,
  summarizeCompetitorResult,
  generateComparisonReport,
} from "@/lib/openai-client";
import { submitRun, waitForCompletion } from "@/lib/tinyfish";

export const maxDuration = 300;
export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  const { competitors, question } = (await request.json()) as {
    competitors: Competitor[];
    question: string;
  };

  if (!competitors?.length || !question) {
    return new Response(
      JSON.stringify({ error: "Missing competitors or question" }),
      { status: 400 }
    );
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      function send(event: ResearchEvent) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
        );
      }

      try {
        // Step 1: Plan research goals using OpenAI
        send({
          type: "planning",
          message: "Analyzing your question and creating research goals for each competitor...",
        });

        const goals = await planResearchGoals(competitors, question);

        send({
          type: "goals",
          message: `Created ${goals.length} research goals`,
          data: goals,
        });

        // Step 2: Submit Tinyfish runs for all competitors
        const runs: {
          competitor: Competitor;
          goal: string;
          runId: string;
        }[] = [];

        for (const goal of goals) {
          const goalName =
            typeof goal?.competitor_name === "string" ? goal.competitor_name : "";
          const goalUrl =
            typeof goal?.competitor_url === "string" ? goal.competitor_url : "";
          const competitor =
            competitors.find(
              (c) =>
                (goalName &&
                  c.name.toLowerCase() === goalName.toLowerCase()) ||
                (goalUrl && c.url === goalUrl)
            ) || competitors[goals.indexOf(goal)];

          if (!competitor) continue;
          const runGoal =
            typeof goal?.goal === "string" && goal.goal.trim()
              ? goal.goal.trim()
              : `Find information on "${question}" for ${competitor.name}.`;
          let runUrl = goalUrl || competitor.url;
          if (!runUrl.startsWith("http://") && !runUrl.startsWith("https://")) {
            runUrl = `https://${runUrl}`;
          }
          try {
            new URL(runUrl);
          } catch {
            send({
              type: "error",
              competitor: competitor.name,
              message: `Invalid URL for ${competitor.name}: "${runUrl}"`,
            });
            continue;
          }

          send({
            type: "submitting",
            competitor: competitor.name,
            message: `Dispatching agent to ${competitor.name}...`,
            data: { url: runUrl, goal: runGoal },
          });

          try {
            const runId = await submitRun(runUrl, runGoal);
            runs.push({ competitor, goal: runGoal, runId });
            send({
              type: "submitting",
              competitor: competitor.name,
              message: `Agent dispatched for ${competitor.name} (run: ${runId.slice(0, 8)}...)`,
            });
          } catch (err) {
            send({
              type: "error",
              competitor: competitor.name,
              message: `Failed to dispatch agent for ${competitor.name}: ${err instanceof Error ? err.message : "Unknown error"}`,
            });
          }
        }

        // Step 3: Poll for results
        const completedResults: {
          name: string;
          summary: string;
          rawResult: unknown;
        }[] = [];

        for (const run of runs) {
          send({
            type: "polling",
            competitor: run.competitor.name,
            message: `Waiting for ${run.competitor.name} results...`,
          });

          try {
            const result = await waitForCompletion(run.runId, (status) => {
              send({
                type: "polling",
                competitor: run.competitor.name,
                message: `${run.competitor.name}: ${status}`,
              });
            });

            send({
              type: "result",
              competitor: run.competitor.name,
              message: `Got results for ${run.competitor.name}`,
              data: result,
            });

            // Step 4: Summarize each result with OpenAI
            if (result.status === "COMPLETED" && result.result) {
              send({
                type: "summarizing",
                competitor: run.competitor.name,
                message: `Summarizing findings for ${run.competitor.name}...`,
              });

              const summary = await summarizeCompetitorResult(
                run.competitor.name,
                question,
                result.result
              );

              send({
                type: "summary",
                competitor: run.competitor.name,
                message: summary,
                data: { rawResult: result.result },
              });

              completedResults.push({
                name: run.competitor.name,
                summary,
                rawResult: result.result,
              });
            } else {
              send({
                type: "error",
                competitor: run.competitor.name,
                message: `Agent run for ${run.competitor.name} ended with status: ${result.status}${result.error ? ` - ${result.error}` : ""}`,
              });
            }
          } catch (err) {
            send({
              type: "error",
              competitor: run.competitor.name,
              message: `Error polling ${run.competitor.name}: ${err instanceof Error ? err.message : "Unknown error"}`,
            });
          }
        }

        // Step 5: Generate comparison report
        if (completedResults.length > 0) {
          send({
            type: "summarizing",
            message: "Generating comparison report...",
          });

          const report = await generateComparisonReport(
            question,
            completedResults
          );

          send({
            type: "done",
            message: report,
          });
        } else {
          send({
            type: "done",
            message: "No results were collected. Please check your competitor URLs and try again.",
          });
        }
      } catch (err) {
        send({
          type: "error",
          message: `Research failed: ${err instanceof Error ? err.message : "Unknown error"}`,
        });
        send({
          type: "done",
          message: "Research encountered an error and could not complete.",
        });
      }

      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
