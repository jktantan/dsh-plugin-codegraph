# MyBatis / MyBatis-Plus v1 — Implementation Plan

Date: 2026-12-25. User m00147 approved design m00105. Branch `feat/mybatis-data-graph` is checked out after the initial `.git/refs` denial was resolved; work stays uncommitted.

1. Red: author packages/tree-sitter/tests/mybatis-data.spec.ts covering DDL migration merge, XML/annotation SQL, dynamic certainty, entity mappings, gaps and Wrapper.
2. Green: implement packages/tree-sitter/src/mybatis.ts (SQL lexer/parser, XML flattening, Java scanner, entity/Wrapper mapping).
3. Integrate: auxiliary source scan, GraphBuildJob merging, writeGraph metadata/data_gaps; integration test.
4. Query: service mapping operation/types, SQLite mapping and impact/trace kinds; store test.
5. Tool: schema/parameters/dispatch/render/callTitle; tests.
6. Verify: pnpm run build, targeted vitest, full pnpm test.