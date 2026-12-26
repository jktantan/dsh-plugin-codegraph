import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Structgraph from '@jktantan/dsh-plugin-structgraph-service'
import * as StructgraphTreeSitter from '../src/index.ts'
import { writeProject } from './fixture.ts'

const ORDER_ENTITY = [
  'package com.shop.order;',
  '@TableName("t_order")',
  'public class Order {',
  '  @TableId("id")',
  '  private Long id;',
  '  @TableField("order_status")',
  '  private String status;',
  '  private BigDecimal amount;',
  '  @TableField("missing_ddl")',
  '  private String note;',
  '}',
].join('\n')

const ORDER_MAPPER = [
  'package com.shop.order;',
  'public interface OrderMapper extends BaseMapper<Order> {',
  '  @Select("SELECT id, order_status FROM t_order WHERE id = #{id}")',
  '  Order findById(@Param("id") Long id);',
  '  @Update("UPDATE t_order SET order_status = #{status} WHERE id = #{id}")',
  '  int updateStatus(@Param("id") Long id, @Param("status") String status);',
  '  List<Order> selectById(Long id);',
  '  List<Order> listActive(String status);',
  '  List<Order> byTable();',
  '  List<Order> selectBroken();',
  '}',
].join('\n')

const CONST_MAPPER = [
  'package com.shop.order;',
  'public interface ConstMapper {',
  '  @Select(SQL_TEXT)',
  '  int countAll();',
  '}',
].join('\n')

const ORDER_SERVICE = [
  'package com.shop.order;',
  'public class OrderService {',
  '  private OrderMapper orderMapper;',
  '  public String lookup(Long id) {',
  '    return orderMapper.selectById(id);',
  '  }',
  '  public int markRead(Long id) {',
  '    return orderMapper.updateStatus(id, "READ");',
  '  }',
  '  public List<Order> list() {',
  '    LambdaQueryWrapper<Order> q = new LambdaQueryWrapper<>();',
  '    q.eq(Order::getStatus, "PAID");',
  '    return orderMapper.selectList(q);',
  '  }',
  '  public int finish(Long id) {',
  '    LambdaUpdateWrapper<Order> u = new LambdaUpdateWrapper<>();',
  '    u.set(Order::getStatus, "DONE").eq(Order::getId, id);',
  '    return orderMapper.update(null, u);',
  '  }',
  '  public int raw(Long id) {',
  '    LambdaQueryWrapper<Order> q = new LambdaQueryWrapper<>();',
  '    q.eq(Order::getId, id).apply("1=1");',
  '    return orderMapper.selectCount(q);',
  '  }',
  '}',
].join('\n')

const MAPPER_XML = [
  '<?xml version="1.0"?>',
  '<mapper namespace="com.shop.order.OrderMapper">',
  '  <resultMap id="OrderMap" type="com.shop.order.Order">',
  '    <id column="id" property="id"/>',
  '    <result column="order_status" property="status"/>',
  '    <result column="amount" property="amount"/>',
  '  </resultMap>',
  '  <sql id="baseCols">id, order_status, amount</sql>',
  '  <select id="selectById" resultMap="OrderMap">',
  '    SELECT <include refid="baseCols"/> FROM t_order WHERE id = #{id}',
  '  </select>',
  '  <select id="listActive" resultMap="OrderMap">',
  '    SELECT id, order_status FROM t_order',
  '    <where>',
  '      <if test="status != null">AND order_status = #{status}</if>',
  '    </where>',
  '  </select>',
  '  <select id="byTable">SELECT id FROM ${tableName}</select>',
  '  <select id="selectBroken">SELECT <include refid="noSuchFragment"/> FROM t_order</select>',
  '</mapper>',
].join('\n')

const SCHEMA = [
  'CREATE TABLE t_order (',
  '  id bigint NOT NULL,',
  '  order_status varchar(32) DEFAULT NULL,',
  '  amount decimal(10,2),',
  '  remark varchar(255),',
  '  PRIMARY KEY (id)',
  ');',
].join('\n')

async function indexedProject() {
  const root = await writeProject({
    'db/V1__init.sql': SCHEMA,
    'src/main/java/com/shop/order/Order.java': ORDER_ENTITY,
    'src/main/java/com/shop/order/OrderMapper.java': ORDER_MAPPER,
    'src/main/java/com/shop/order/ConstMapper.java': CONST_MAPPER,
    'src/main/java/com/shop/order/OrderService.java': ORDER_SERVICE,
    'src/main/resources/mapper/OrderMapper.xml': MAPPER_XML,
  })
  const ctx = new Context()
  await ctx.plugin(Structgraph)
  await ctx.plugin(LocalFileSystem, {})
  await ctx.plugin(StructgraphTreeSitter, {
    watch: false,
    sqlDatabases: [{ database: 'mysql', dialect: 'mysql', include: ['**'] }],
  })
  const report = await ctx.structgraph.index(root)
  const StructgraphSqlite = await import('../../sqlite/src/index.ts')
  await ctx.plugin(StructgraphSqlite)
  return { root, ctx, report }
}

describe('MyBatis data graph end-to-end', () => {
  it('indexes DDL, entity, XML mapper, annotation SQL and Wrapper into one queryable graph', async () => {
    const { root, ctx, report } = await indexedProject()
    // Four Java files are parsed as code; the .sql and mapper .xml are auxiliary data sources.
    expect(report.filesIndexed).toBe(4)
    const mapping = await ctx.structgraph.query({ operation: 'mapping', projectRoot: root, limit: 20 })
    expect(mapping.totalTables).toBe(1)
    expect(mapping.truncated).toBe(false)
    expect(mapping.tables).toHaveLength(1)
    const table = mapping.tables[0]!
    expect(table.table).toBe('t_order')
    expect(table.tableId).toBe('table:mysql:t_order')
    expect(table.entities).toEqual([
      expect.objectContaining({ entityName: 'Order', source: 'annotation', filePath: 'src/main/java/com/shop/order/Order.java' }),
    ])
    const column = (name: string) => table.columns.find(item => item.column === name)!
    expect(column('order_status').hasDdl).toBe(true)
    expect(column('order_status').fields.map(field => field.fieldName)).toEqual(expect.arrayContaining(['status']))
    expect(column('order_status').fields.map(field => field.source)).toEqual(expect.arrayContaining(['annotation', 'resultMap']))
    expect(column('id').fields.map(field => field.fieldName)).toEqual(expect.arrayContaining(['id']))
    expect(column('amount').fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ fieldName: 'amount', source: 'convention' }),
      expect.objectContaining({ fieldName: 'amount', source: 'resultMap' }),
    ]))
    expect(column('remark').fields).toEqual([])
    expect(column('missing_ddl').hasDdl).toBe(false)
    expect(column('missing_ddl').fields).toEqual([expect.objectContaining({ fieldName: 'note', source: 'annotation' })])
    expect(mapping.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'sql_column_without_entity', table: 't_order', column: 'remark' }),
      expect.objectContaining({ kind: 'entity_column_without_ddl', table: 't_order', column: 'missing_ddl' }),
    ]))
    expect(mapping.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'dynamic_table_name', filePath: 'src/main/resources/mapper/OrderMapper.xml' }),
      expect.objectContaining({ kind: 'missing_include' }),
      expect.objectContaining({ kind: 'annotation_sql_constant', filePath: 'src/main/java/com/shop/order/ConstMapper.java' }),
      expect.objectContaining({ kind: 'wrapper_raw_sql', symbol: 'OrderService.raw' }),
    ]))
    // Narrowing by a table or a column keeps the same table report.
    const filtered = await ctx.structgraph.query({ operation: 'mapping', projectRoot: root, symbol: 'order_status', limit: 20 })
    expect(filtered.tables.map(item => item.table)).toEqual(['t_order'])
    const limited = await ctx.structgraph.query({ operation: 'mapping', projectRoot: root, limit: 0 })
    expect(limited).toMatchObject({ totalTables: 1, truncated: true, tables: [] })
  })

  it('answers column impact with XML, annotation and Wrapper statements plus mapper and service callers', async () => {
    const { root, ctx } = await indexedProject()
    const impact = await ctx.structgraph.query({ operation: 'impact', projectRoot: root, symbol: 'order_status', depth: 8, limit: 300 })
    expect(impact.subject).toMatchObject({ kind: 'column', name: 'order_status' })
    expect(impact.ambiguous).toBe(false)
    const reached = impact.entries.map(entry => `${entry.node.kind}:${entry.node.name}`)
    expect(reached).toEqual(expect.arrayContaining([
      'statement:findById',
      'statement:selectById',
      'statement:listActive',
      'statement:updateStatus',
      'statement:list#wrapper',
      'statement:finish#wrapper',
      'method:findById',
      'method:selectById',
      'method:listActive',
      'method:updateStatus',
      'method:markRead',
      'method:list',
      'method:finish',
      'method:lookup',
    ]))
    // A write-only wrapper still reaches through its containing method and the service method calling it.
    const finish = impact.entries.find(entry => entry.node.kind === 'method' && entry.node.name === 'finish')
    expect(finish).toBeDefined()
    expect(finish?.via).toBe('calls')
  })

  it('maps entity fields back to columns bidirectionally', async () => {
    const { root, ctx } = await indexedProject()
    const report = await ctx.structgraph.query({ operation: 'mapping', projectRoot: root, symbol: 'Order', limit: 20 })
    expect(report.tables).toHaveLength(1)
    const status = report.tables[0]!.columns.find(column => column.column === 'order_status')!
    expect(status.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({
        qualifiedName: 'src/main/java/com/shop/order/Order.java::Order.status',
        filePath: 'src/main/java/com/shop/order/Order.java',
        line: 7,
        source: 'annotation',
      }),
    ]))
  })
})
