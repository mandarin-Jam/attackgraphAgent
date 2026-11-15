import { randomBytes } from "node:crypto";
import { AttackgraphError } from "@attackgraph/shared";
import { type DockerNetworkInspect, type DockerPort, dockerErrorMessage } from "./docker.js";
import { MANAGED_LABEL, TASK_LABEL } from "./manager.js";

/**
 * Each task runs on its own non-internal bridge network. Containers egress
 * directly through Docker NAT; the network only isolates tasks from each other.
 */

export interface TaskNetwork {
  name: string;
  inspect: DockerNetworkInspect;
  remove(): Promise<void>;
}

function networkName(taskId: string): string {
  const cleaned = taskId
    .trim()
    .replace(/[^a-zA-Z0-9_.-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .slice(0, 48);
  return `attackgraph-task-${cleaned.length === 0 ? "task" : cleaned}-${randomBytes(4).toString("hex")}`;
}

export async function createTaskNetwork(docker: DockerPort, taskId: string): Promise<TaskNetwork> {
  if (docker.createNetwork === undefined) {
    throw new AttackgraphError("SANDBOX_ERROR", "Docker 端口不支持创建任务网络");
  }
  let handle: Awaited<ReturnType<NonNullable<DockerPort["createNetwork"]>>>;
  try {
    handle = await docker.createNetwork({
      Name: networkName(taskId),
      Driver: "bridge",
      Internal: false,
      Labels: {
        [MANAGED_LABEL]: "true",
        [TASK_LABEL]: taskId,
        "attackgraph.role": "task",
      },
    });
  } catch (error) {
    throw new AttackgraphError("SANDBOX_ERROR", `创建任务网络失败：${dockerErrorMessage(error)}`);
  }

  let inspect: DockerNetworkInspect;
  try {
    inspect = await handle.inspect();
  } catch (error) {
    await handle.remove().catch(() => undefined);
    throw new AttackgraphError("SANDBOX_ERROR", `读取任务网络失败：${dockerErrorMessage(error)}`);
  }

  return {
    name: inspect.Name ?? handle.id,
    inspect,
    remove: async () => {
      await handle.remove();
    },
  };
}
