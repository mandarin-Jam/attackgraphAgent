#!/usr/bin/env node

import { runCli } from "./cli.js";
import { loadDotEnv } from "./env.js";

loadDotEnv();
process.exitCode = await runCli(process.argv.slice(2));
