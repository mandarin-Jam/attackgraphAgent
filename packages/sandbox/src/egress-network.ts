import { randomBytes } from "node:crypto";
import { AttackgraphError } from "@attackgraph/shared";
import { type DockerNetworkInspect, type DockerPort, dockerErrorMessage } from "./docker.js";
import { MANAGED_LABEL, TASK_LABEL } from "./manager.js";

/**
 * SBX-8: each task gets an `internal` Docker network. Containers on it have no
 * route to the internet; the only reachable host endpoint is the egress proxy
 * bound to the network gateway.
 */

export interface TaskEgressNetwork {
  name: string;
  gateway: string;
  inspect: DockerNetworkInspect;
  remove(): Promise<void>;
}

function networkName(taskId: string): string {
  const cleaned = taskId
    .trim()
    .replace(/[^a-zA-Z0-9_.-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .slice(0, 48);
  return `attackgraph-egress-${cleaned.length === 0 ? "task" : cleaned}-${randomBytes(4).toString("hex")}`;
}

export async function createTaskEgressNetwork(
  docker: DockerPort,
  taskId: string,
): Promise<TaskEgressNetwork> {
  if (docker.createNetwork === undefined) {
    throw new AttackgraphError("SANDBOX_ERROR", "Docker 端口不支持创建隔离网络");
  }
  let handle: Awaited<ReturnType<NonNullable<DockerPort["createNetwork"]>>>;
  try {
    handle = await docker.createNetwork({
      Name: networkName(taskId),
      Driver: "bridge",
      Internal: true,
      Labels: {
        [MANAGED_LABEL]: "true",
        [TASK_LABEL]: taskId,
        "attackgraph.role": "egress",
      },
    });
  } catch (error) {
    throw new AttackgraphError(
      "SANDBOX_ERROR",
      `创建任务隔离网络失败：${dockerErrorMessage(error)}`,
    );
  }

  let inspect: DockerNetworkInspect;
  try {
    inspect = await handle.inspect();
  } catch (error) {
    await handle.remove().catch(() => undefined);
    throw new AttackgraphError("SANDBOX_ERROR", `读取隔离网络失败：${dockerErrorMessage(error)}`);
  }
  const gateway = inspect.IPAM?.Config?.find(
    (entry) => typeof entry.Gateway === "string" && entry.Gateway.length > 0,
  )?.Gateway;
  if (gateway === undefined) {
    await handle.remove().catch(() => undefined);
    throw new AttackgraphError("SANDBOX_ERROR", "隔离网络没有网关地址");
  }

  return {
    name: inspect.Name ?? handle.id,
    gateway,
    inspect,
    remove: async () => {
      await handle.remove();
    },
  };
}
