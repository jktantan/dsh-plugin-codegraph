import { describe, expect, it } from 'vitest'
import type { GraphNode } from '../src/resolve.ts'
import { extractMyBatisData } from '../src/mybatis.ts'
import { splitSqlStatements, tokenizeSql } from '../src/mybatis-sql.ts'
import type { SqlDatabaseConfig } from '../src/sql-config.ts'

const MYSQL_TEST_CONFIG: SqlDatabaseConfig = {
  rules: [{ database: 'mysql', dialect: 'mysql', include: ['**'] }],
  defaultDatabase: 'default',
}

function codeNode(path: string, kind: string, name: string, line = 1, extra: Partial<GraphNode> = {}): GraphNode {
  return {
    id: `${path}:${line}:0`, kind, name,
    qualifiedName: extra.qualifiedName ?? `${path}::${name}`,
    filePath: path, language: path.endsWith('.java') ? 'java' : 'unknown',
    startLine: line, endLine: line, startColumn: 0, endColumn: 0,
    isExported: true, isAsync: false, isStatic: false, isAbstract: false,
    visibility: null, signature: null, docstring: null, typeParameters: [], decorators: [], updatedAt: 0,
    ...extra,
    isTest: extra.isTest ?? false,
  }
}

const sampleJava = {
  path: 'src/main/java/com/shop/order/OrderMapper.java', language: 'java', text: [
    'package com.shop.order;',
    'public interface OrderMapper extends BaseMapper<Order> {',
    '  @Select("SELECT id, order_status FROM t_order WHERE id = #{id}")',
    '  Order findById(Long id);',
    '  @Update("UPDATE t_order SET order_status = #{status} WHERE id = #{id}")',
    '  int updateStatus(Long id, String status);',
    '}',
  ].join('\n'),
}
const orderEntityPath = 'src/main/java/com/shop/order/Order.java'
const orderEntity = {
  path: orderEntityPath, language: 'java', text: [
    'package com.shop.order;',
    '@TableName("t_order")',
    'public class Order {',
    '  @TableId("id")',
    '  private Long id;',
    '  @TableField("order_status")',
    '  private String status;',
    '  private BigDecimal amount;',
    '  private String ghost;',
    '}',
  ].join('\n'),
}
const schemaSql = {
  path: 'db/schema.sql', language: 'sql', text: [
    'CREATE TABLE `t_order` (',
    '  `id` bigint NOT NULL,',
    '  `order_status` varchar(32) DEFAULT NULL,',
    '  `amount` decimal(10,2),',
    '  PRIMARY KEY (`id`),',
    '  KEY idx_status (`order_status`)',
    ');',
    'ALTER TABLE t_order ADD COLUMN remark varchar(255);',
  ].join('\n'),
}
const mapperXml = {
  path: 'src/main/resources/mapper/OrderMapper.xml', language: 'xml', text: [
    '<?xml version="1.0"?>',
    '<mapper namespace="com.shop.order.OrderMapper">',
    '  <resultMap id="OrderMap" type="com.shop.order.Order">',
    '    <id column="id" property="id"/>',
    '    <result column="order_status" property="status"/>',
    '  </resultMap>',
    '  <sql id="baseCols">id, order_status, amount</sql>',
    '  <select id="findById" resultMap="OrderMap">',
    '    SELECT <include refid="baseCols"/> FROM t_order WHERE id = #{id}',
    '  </select>',
    '  <update id="updateStatus">',
    '    UPDATE t_order SET order_status = #{status} WHERE id = #{id}',
    '  </update>',
    '  <select id="searchByStatus" resultType="com.shop.order.Order">',
    '    SELECT id FROM t_order',
    '    <where>',
    '      <if test="status != null">AND order_status = #{status}</if>',
    '    </where>',
    '  </select>',
    '</mapper>',
  ].join('\n'),
}

function existingNodes(): GraphNode[] {
  const mapper = sampleJava.path
  return [
    codeNode(mapper, 'interface', 'OrderMapper', 2, { qualifiedName: `${mapper}::OrderMapper` }),
    codeNode(mapper, 'method', 'findById', 4, { qualifiedName: `${mapper}::OrderMapper.findById` }),
    codeNode(mapper, 'method', 'updateStatus', 6, { qualifiedName: `${mapper}::OrderMapper.updateStatus` }),
    codeNode(orderEntityPath, 'class', 'Order', 3, { qualifiedName: `${orderEntityPath}::Order` }),
    codeNode(orderEntityPath, 'field', 'id', 5, { qualifiedName: `${orderEntityPath}::Order.id` }),
    codeNode(orderEntityPath, 'field', 'status', 7, { qualifiedName: `${orderEntityPath}::Order.status` }),
    codeNode(orderEntityPath, 'field', 'amount', 8, { qualifiedName: `${orderEntityPath}::Order.amount` }),
    codeNode(orderEntityPath, 'field', 'ghost', 9, { qualifiedName: `${orderEntityPath}::Order.ghost` }),
  ]
}

describe('MyBatis data layer', () => {
  it('merges DDL migrations into one logical table and extracts columns', () => {
    const data = extractMyBatisData([schemaSql], [], 123, MYSQL_TEST_CONFIG)
    const tables = data.nodes.filter(node => node.kind === 'table')
    expect(tables).toHaveLength(1)
    expect(tables[0]?.qualifiedName).toBe('t_order')
    const columns = data.nodes.filter(node => node.kind === 'column').map(node => node.name).sort()
    expect(columns).toEqual(['amount', 'id', 'order_status', 'remark'])
    expect(data.edges.filter(edge => edge.kind === 'defines').map(edge => edge.target).sort()).toEqual(['column:mysql:t_order.amount', 'column:mysql:t_order.id', 'column:mysql:t_order.order_status', 'column:mysql:t_order.remark'])
    expect(data.nodes.every(node => node.updatedAt === 123)).toBe(true)
  })

  it('extracts XML statements, includes, dynamic certainty and resultMap/annotation/convention mappings', () => {
    const data = extractMyBatisData([sampleJava, orderEntity, schemaSql, mapperXml], existingNodes(), 42, MYSQL_TEST_CONFIG)
    const statements = data.nodes.filter(node => node.kind === 'statement')
    const qualified = statements.map(node => node.qualifiedName).sort()
    expect(qualified).toEqual([
      'com.shop.order.OrderMapper.findById',
      'com.shop.order.OrderMapper.findById',
      'com.shop.order.OrderMapper.searchByStatus',
      'com.shop.order.OrderMapper.updateStatus',
      'com.shop.order.OrderMapper.updateStatus',
    ])
    const xmlFind = statements.find(node => node.filePath === mapperXml.path && node.name === 'findById')!
    const methodFind = `${sampleJava.path}:4:0`
    expect(data.edges.some(edge => edge.source === methodFind && edge.target === xmlFind.id && edge.kind === 'calls')).toBe(true)
    const xmlEdge = (col: string) => data.edges.find(edge => edge.source === xmlFind.id && edge.target === `column:mysql:t_order.${col}` && edge.kind === 'reads')
    expect(xmlEdge('id')?.metadata?.certainty).toBe('certain')
    expect(xmlEdge('order_status')?.metadata?.certainty).toBe('certain')
    expect(xmlEdge('amount')?.metadata?.certainty).toBe('certain')
    const dynamic = statements.find(node => node.name === 'searchByStatus')!
    const statusEdge = data.edges.find(edge => edge.source === dynamic.id && edge.target === 'column:mysql:t_order.order_status')
    expect(statusEdge?.kind).toBe('reads')
    expect(statusEdge?.metadata?.certainty).toBe('possible')
    const updateStmt = statements.find(node => node.filePath === mapperXml.path && node.name === 'updateStatus')!
    expect(data.edges.some(edge => edge.source === updateStmt.id && edge.target === 'column:mysql:t_order.order_status' && edge.kind === 'writes')).toBe(true)
    expect(data.edges.some(edge => edge.source === `${orderEntityPath}:7:0` && edge.target === 'column:mysql:t_order.order_status' && edge.kind === 'maps')).toBe(true)
    expect(data.edges.some(edge => edge.source === `${orderEntityPath}:7:0` && edge.target === 'column:mysql:t_order.order_status' && edge.kind === 'maps' && edge.metadata?.source === 'resultMap')).toBe(true)
    expect(data.edges.some(edge => edge.source === `${orderEntityPath}:8:0` && edge.target === 'column:mysql:t_order.amount' && edge.kind === 'maps' && edge.metadata?.source === 'convention')).toBe(true)
    const ghost = data.nodes.find(node => node.id === 'column:mysql:t_order.ghost')
    expect(ghost?.qualifiedName).toBe('column:t_order.ghost')
    expect(ghost?.name).toBe('ghost')
  })

  it('records gaps for constant annotation SQL, dynamic table names and broken SQL instead of guessing', () => {
    const constant = { path: 'src/ConstMapper.java', language: 'java', text: [
      'package demo; public interface ConstMapper {',
      '  @Select(SQL_TEXT)',
      '  int countAll();',
      '}',
    ].join('\n') }
    const dynamicMapper = { path: 'resources/DynMapper.xml', language: 'xml', text: [
      '<mapper namespace="demo.DynMapper">',
      '  <select id="byTable">SELECT id FROM ${tableName} WHERE id = #{id}</select>',
      '  <select id="byStatus">SELECT id FROM t_order <if test="s != null">WHERE order_status = #{s}</if></select>',
      '</mapper>',
    ].join('\n') }
    const broken = { path: 'db/broken.sql', language: 'sql', text: 'CREATE TABLE broken ( id bigint' }
    const data = extractMyBatisData([constant, dynamicMapper, broken], [codeNode('src/ConstMapper.java', 'method', 'countAll', 3, { qualifiedName: 'src/ConstMapper.java::ConstMapper.countAll' })], 1, MYSQL_TEST_CONFIG)
    expect(data.gaps.some(gap => gap.kind === 'annotation_sql_constant' && gap.filePath === 'src/ConstMapper.java')).toBe(true)
    expect(data.gaps.some(gap => gap.kind === 'dynamic_table_name' && gap.filePath === 'resources/DynMapper.xml')).toBe(true)
    expect(data.gaps.some(gap => gap.filePath === 'db/broken.sql' && (gap.kind === 'sql_syntax_error' || gap.kind === 'sql_parse_error'))).toBe(true)
    const byTable = data.nodes.find(node => node.kind === 'statement' && node.name === 'byTable')!
    expect(data.edges.filter(edge => edge.source === byTable.id && (edge.kind === 'reads' || edge.kind === 'writes') && edge.target.startsWith('table:'))).toEqual([])
    const byStatus = data.nodes.find(node => node.kind === 'statement' && node.name === 'byStatus')!
    expect(data.edges.find(edge => edge.source === byStatus.id && edge.target === 'column:mysql:t_order.order_status')?.metadata?.certainty).toBe('possible')
  })

  it('recognizes lambda Wrapper reads and writes inside a Java method', () => {
    const servicePath = 'src/main/java/com/shop/order/OrderService.java'
    const service = { path: servicePath, language: 'java', text: [
      'package com.shop.order;',
      'public class OrderService {',
      '  private OrderMapper orderMapper;',
      '  public List<Order> listActive() {',
      '    LambdaQueryWrapper<Order> q = new LambdaQueryWrapper<>();',
      '    q.eq(Order::getStatus, "PAID");',
      '    return orderMapper.selectList(q);',
      '  }',
      '  public int finish(Long id) {',
      '    LambdaUpdateWrapper<Order> u = new LambdaUpdateWrapper<>();',
      '    u.set(Order::getStatus, "DONE").eq(Order::getId, id);',
      '    return orderMapper.update(null, u);',
      '  }',
      '}',
    ].join('\n') }
    const existing = existingNodes().concat([
      codeNode(servicePath, 'class', 'OrderService', 2, { qualifiedName: `${servicePath}::OrderService` }),
      codeNode(servicePath, 'method', 'listActive', 4, { qualifiedName: `${servicePath}::OrderService.listActive` }),
      codeNode(servicePath, 'method', 'finish', 9, { qualifiedName: `${servicePath}::OrderService.finish` }),
    ])
    const data = extractMyBatisData([service, orderEntity, schemaSql, sampleJava], existing, 5, MYSQL_TEST_CONFIG)
    const wrappers = data.nodes.filter(node => node.kind === 'statement' && node.name.includes('#wrapper'))
    expect(wrappers.length).toBe(2)
    const read = wrappers.find(node => node.qualifiedName.endsWith('listActive#wrapper'))!
    expect(read.qualifiedName).toBe('com.shop.order.OrderService.listActive#wrapper')
    expect(data.edges.some(edge => edge.source === read.id && edge.target === 'column:mysql:t_order.order_status' && edge.kind === 'reads')).toBe(true)
    expect(data.edges.some(edge => edge.source === `${servicePath}:4:0` && edge.target === read.id && edge.kind === 'calls')).toBe(true)
    const write = wrappers.find(node => node.qualifiedName.endsWith('finish#wrapper'))!
    expect(data.edges.some(edge => edge.source === write.id && edge.target === 'column:mysql:t_order.order_status' && edge.kind === 'writes')).toBe(true)
    expect(data.edges.some(edge => edge.source === write.id && edge.target === 'column:mysql:t_order.id' && edge.kind === 'reads')).toBe(true)
  })

  it('keeps SQL columns after #{parameter} placeholders in annotations and standalone SQL files', () => {
    const segments = splitSqlStatements('SELECT id FROM t_order WHERE id = #{id}; UPDATE t_order SET remark = #{remark} WHERE id = #{id};')
    expect(segments).toHaveLength(2)
    expect(tokenizeSql(segments[1]!.text).some(token => token.kind === 'param' && token.value === 'remark')).toBe(true)
    const paramMapper = { path: 'src/ParamMapper.java', language: 'java', text: [
      'package demo; public interface ParamMapper {',
      '  @Update("UPDATE t_order SET remark = #{remark} WHERE id = #{id} AND order_status = #{orderStatus}")',
      '  int updateRemark(Long id, String remark, String orderStatus);',
      '}',
    ].join('\n') }
    const data = extractMyBatisData([paramMapper, schemaSql], [], 1, MYSQL_TEST_CONFIG)
    const statement = data.nodes.find(node => node.kind === 'statement')!
    const target = (column: string) => data.edges.find(edge => edge.source === statement.id && edge.target === 'column:mysql:t_order.' + column)
    expect(target('remark')?.kind).toBe('writes')
    expect(target('id')?.kind).toBe('reads')
    expect(target('order_status')?.kind).toBe('reads')
  })

  it('does not treat generic type arguments as mapper receiver types', () => {
    const callerPath = 'src/ReportService.java'
    const caller = { path: callerPath, language: 'java', text: [
      'package com.shop.order;',
      'public class ReportService {',
      '  private List<OrderMapper> mappers;',
      '  private OrderMapper directMapper;',
      '  public void viaGeneric() {',
      '    mappers.updateStatus(1L);',
      '  }',
      '  public void viaDirect() {',
      '    directMapper.updateStatus(1L);',
      '  }',
      '}',
    ].join('\n') }
    const existing = existingNodes().concat([
      codeNode(callerPath, 'class', 'ReportService', 2, { qualifiedName: `${callerPath}::ReportService` }),
      codeNode(callerPath, 'method', 'viaGeneric', 5, { qualifiedName: `${callerPath}::ReportService.viaGeneric` }),
      codeNode(callerPath, 'method', 'viaDirect', 8, { qualifiedName: `${callerPath}::ReportService.viaDirect` }),
    ])
    const data = extractMyBatisData([caller, sampleJava, orderEntity, schemaSql], existing, 1, MYSQL_TEST_CONFIG)
    const target = `${sampleJava.path}:6:0`
    const callFrom = (path: string) => data.edges.find(edge => edge.source === path && edge.target === target && edge.kind === 'calls')
    expect(callFrom(`${callerPath}:5:0`)).toBeUndefined()
    expect(callFrom(`${callerPath}:8:0`)).toBeDefined()
  })

  it('recognizes Wrapper variables initialized by MyBatis-Plus factory methods', () => {
    const servicePath = 'src/main/java/com/shop/order/WrapperService.java'
    const service = { path: servicePath, language: 'java', text: [
      'package com.shop.order;',
      'public class WrapperService {',
      '  private OrderMapper orderMapper;',
      '  public List<Order> listActive() {',
      '    LambdaQueryWrapper<Order> q = Wrappers.lambdaQuery();',
      '    q.eq(Order::getStatus, "PAID");',
      '    return orderMapper.selectList(q);',
      '  }',
      '  public int finish(Long id) {',
      '    LambdaUpdateWrapper<Order> u = Wrappers.lambdaUpdate();',
      '    u.set(Order::getStatus, "DONE").eq(Order::getId, id);',
      '    return orderMapper.update(null, u);',
      '  }',
      '}',
    ].join('\n') }
    const existing = existingNodes().concat([
      codeNode(servicePath, 'class', 'WrapperService', 2, { qualifiedName: `${servicePath}::WrapperService` }),
      codeNode(servicePath, 'method', 'listActive', 4, { qualifiedName: `${servicePath}::WrapperService.listActive` }),
      codeNode(servicePath, 'method', 'finish', 9, { qualifiedName: `${servicePath}::WrapperService.finish` }),
    ])
    const data = extractMyBatisData([service, orderEntity, schemaSql, sampleJava], existing, 5, MYSQL_TEST_CONFIG)
    const wrappers = data.nodes.filter(node => node.kind === 'statement' && node.name.includes('#wrapper'))
    expect(wrappers).toHaveLength(2)
    const read = wrappers.find(node => node.qualifiedName.endsWith('listActive#wrapper'))!
    expect(data.edges.some(edge => edge.source === read.id && edge.target === 'column:mysql:t_order.order_status' && edge.kind === 'reads')).toBe(true)
    const write = wrappers.find(node => node.qualifiedName.endsWith('finish#wrapper'))!
    expect(data.edges.some(edge => edge.source === write.id && edge.target === 'column:mysql:t_order.order_status' && edge.kind === 'writes')).toBe(true)
    expect(data.edges.some(edge => edge.source === write.id && edge.target === 'column:mysql:t_order.id' && edge.kind === 'reads')).toBe(true)
  })

  it('retires dropped and renamed DDL columns so only the final schema stays declared', () => {
    const migrations = { path: 'db/V1__migrations.sql', language: 'sql', text: [
      'CREATE TABLE t_order (id bigint, legacy varchar(32), old_name varchar(32), keep_me varchar(32));',
      'ALTER TABLE t_order DROP COLUMN legacy;',
      'ALTER TABLE t_order CHANGE COLUMN old_name new_name varchar(32);',
      'ALTER TABLE t_order ADD COLUMN added_col varchar(32);',
    ].join('\n') }
    const data = extractMyBatisData([migrations], [], 1, MYSQL_TEST_CONFIG)
    const columns = data.nodes.filter(node => node.kind === 'column')
    expect(columns.map(node => node.name).sort()).toEqual(['added_col', 'id', 'keep_me', 'new_name'])
    expect(columns.every(node => node.decorators.includes('ddl'))).toBe(true)
  })

  it('records dynamic <script> annotation SQL as an explicit gap while keeping the mapper call', () => {
    const scriptMapper = { path: 'src/ScriptMapper.java', language: 'java', text: [
      'package demo; public interface ScriptMapper {',
      '  @Select({"<script>", "SELECT id FROM t_order", "<if test=\\"id != null\\">WHERE id = #{id}</if>", "</script>"})',
      '  List<Long> findIds(Long id);',
      '}',
    ].join('\n') }
    const data = extractMyBatisData([scriptMapper, schemaSql], [codeNode('src/ScriptMapper.java', 'method', 'findIds', 3, { qualifiedName: 'src/ScriptMapper.java::ScriptMapper.findIds' })], 1, MYSQL_TEST_CONFIG)
    const statement = data.nodes.find(node => node.kind === 'statement')!
    expect(statement.name).toBe('findIds')
    expect(data.edges.some(edge => edge.source === 'src/ScriptMapper.java:3:0' && edge.target === statement.id && edge.kind === 'calls')).toBe(true)
    expect(data.gaps).toEqual([expect.objectContaining({ kind: 'annotation_sql_dynamic_script', filePath: 'src/ScriptMapper.java', line: 2, symbol: 'ScriptMapper.findIds' })])
  })

  it('excludes static and transient entity fields from column mappings', () => {
    const entityPath = 'src/main/java/com/shop/order/Inventory.java'
    const entity = { path: entityPath, language: 'java', text: [
      'package com.shop.order;',
      '@TableName("t_order")',
      'public class Inventory {',
      '  private static final long serialVersionUID = 1L;',
      '  private transient String cacheOnly;',
      '  private static String sharedScratch;',
      '  @TableId("id")',
      '  private Long id;',
      '  @TableField("order_status")',
      '  private String status;',
      '}',
    ].join('\n') }
    const existing = [
      codeNode(entityPath, 'class', 'Inventory', 3, { qualifiedName: `${entityPath}::Inventory` }),
      codeNode(entityPath, 'field', 'id', 8, { qualifiedName: `${entityPath}::Inventory.id` }),
      codeNode(entityPath, 'field', 'status', 10, { qualifiedName: `${entityPath}::Inventory.status` }),
    ]
    const data = extractMyBatisData([entity, schemaSql], existing, 1, MYSQL_TEST_CONFIG)
    const mappedFields = data.edges.filter(edge => edge.kind === 'maps' && edge.provenance === 'mybatis-mapping').map(edge => edge.source)
    expect(mappedFields.sort()).toEqual([`${entityPath}:10:0`, `${entityPath}:8:0`, `${entityPath}:3:0`].sort())
    expect(data.nodes.some(node => node.id === 'column:mysql:t_order.serial_version_uid' || node.id === 'column:mysql:t_order.cache_only' || node.id === 'column:mysql:t_order.shared_scratch')).toBe(false)
  })

  it('records explicit gaps for unterminated SQL literals and unsupported standalone statements', () => {
    const malformed = { path: 'db/V2__broken_literal.sql', language: 'sql', text: "SELECT id FROM t_order WHERE remark = 'unterminated" }
    const unsupported = { path: 'db/V3__views_and_session.sql', language: 'sql', text: [
      'CREATE VIEW v_order AS SELECT id FROM t_order;',
      'SET NAMES utf8mb4;',
    ].join('\n') }
    const data = extractMyBatisData([malformed, unsupported, schemaSql], [], 1, MYSQL_TEST_CONFIG)
    expect(data.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'sql_syntax_error', filePath: 'db/V2__broken_literal.sql', line: 1 }),
      expect.objectContaining({ kind: 'unsupported_sql_statement', filePath: 'db/V3__views_and_session.sql', line: 1 }),
      expect.objectContaining({ kind: 'unsupported_sql_statement', filePath: 'db/V3__views_and_session.sql', line: 2 }),
    ]))
    expect(data.nodes.some(node => node.kind === 'statement' && (node.filePath === malformed.path || node.filePath === unsupported.path))).toBe(false)
    expect(data.edges.some(edge => edge.kind === 'reads' && edge.target === 'column:mysql:t_order.remark')).toBe(false)
  })

  it('keeps MyBatis entity column definitions on the mybatis provenance', () => {
    const data = extractMyBatisData([orderEntity], existingNodes(), 1, MYSQL_TEST_CONFIG)
    const defines = data.edges.filter(edge => edge.kind === 'defines' && edge.source === 'table:mysql:t_order')
    expect(defines.map(edge => edge.target).sort()).toEqual([
      'column:mysql:t_order.amount',
      'column:mysql:t_order.ghost',
      'column:mysql:t_order.id',
      'column:mysql:t_order.order_status',
    ])
    expect(defines.every(edge => edge.provenance === 'mybatis')).toBe(true)
    const maps = data.edges.filter(edge => edge.kind === 'maps')
    expect(maps).toHaveLength(5)
    expect(maps.every(edge => edge.provenance === 'mybatis-mapping')).toBe(true)
  })

  it('does not treat a custom Entity annotation as JPA when MyBatis mappings are present', () => {
    const entity = {
      path: 'src/main/java/com/shop/order/LegacyOrder.java', language: 'java', text: [
        'package com.shop.order;',
        'import org.example.Entity;',
        'import com.baomidou.mybatisplus.annotation.TableName;',
        'import com.baomidou.mybatisplus.annotation.TableId;',
        'import com.baomidou.mybatisplus.annotation.TableField;',
        '@Entity',
        '@TableName("t_legacy_orders")',
        'public class LegacyOrder {',
        '  @TableId("id")',
        '  private Long id;',
        '  @TableField("state_code")',
        '  private String state;',
        '}',
      ].join('\n'),
    }
    const prefix = entity.path
    const nodes = [
      codeNode(prefix, 'class', 'LegacyOrder', 8, { qualifiedName: `${prefix}::LegacyOrder` }),
      codeNode(prefix, 'field', 'id', 10, { qualifiedName: `${prefix}::LegacyOrder.id` }),
      codeNode(prefix, 'field', 'state', 12, { qualifiedName: `${prefix}::LegacyOrder.state` }),
    ]
    const data = extractMyBatisData([entity], nodes, 1, MYSQL_TEST_CONFIG)
    expect(data.nodes.filter(node => node.kind === 'table').map(node => node.name)).toEqual(['t_legacy_orders'])
    expect(data.nodes.filter(node => node.kind === 'column').map(node => node.name).sort()).toEqual(['id', 'state_code'])
    expect(data.edges.filter(edge => edge.kind === 'maps')).toHaveLength(3)
    expect(data.edges.filter(edge => edge.provenance === 'jpa-mapping')).toEqual([])
  })
})
