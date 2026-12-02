import { createTestWorld } from "@enoki/api/testing";
import { topologySurfaceSchema, type TopologySurface } from "@enoki/core";
import { loadHighCardinalityNetwork } from "@enoki/test-scenarios";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    recordedTopology: TopologySurface;
  }
}

/** Send only the published surface across the Node/Chromium boundary. */
export default async function setup(project: TestProject) {
  await (
    await createTestWorld()
  ).run(async (world) => {
    await loadHighCardinalityNetwork(world);
    const response = await fetch(new URL("/api/topology", world.url), {
      headers: { Authorization: "Bearer " + world.adminToken },
    });
    if (!response.ok)
      throw new Error("Topology request failed: " + response.status);
    project.provide(
      "recordedTopology",
      topologySurfaceSchema.parse(await response.json()),
    );
  });
}
