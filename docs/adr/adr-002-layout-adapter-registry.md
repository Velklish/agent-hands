# ADR-002: One registry for layout and command hooks

**Status:** Accepted
**Date:** 2026-12-05
**Deciders:** Stack refactoring plan owners

## Context

Layout planning, MCP receipt validation and command hooks each had their own target tables.
A consumer could plan a layout but had no public way to discover the adapter's capabilities or
register a local target.

## Options

Extend the separate tables and keep their paths and capabilities in sync, or give each target
one descriptor with lazy loaders for its implementations.

## Decision

A single registry exposes each target's descriptor and loads only the implementation selected for
an operation. Plans retain their registry for application. Receipt decoding reads descriptors
without loading implementations. Local MCP receipts bind owned entries to the section and map
key at their recorded path. Apply compares that address with the plan. A local reset claim binds
its document path, section and key in both the descriptor and the receipt. The receipt also
records a fingerprint of every written reset value, which is checked before updating or removing
it. OpenCode uses its established address and value for historical receipts.

## Consequences

Consumers can discover capabilities and register local layout targets through the package root.
Built-in command hook formats and journals remain tied to their harnesses. An adapter keeps its
descriptor beside its implementation. The isolation suites exercise selected operations with
sibling implementations removed.
