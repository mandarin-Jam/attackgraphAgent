#!/usr/bin/env node

const [, , command] = process.argv;

console.error(`attackgraph: "${command ?? ""}" is not implemented yet (see IMPLEMENTATION.md)`);
process.exitCode = 1;
