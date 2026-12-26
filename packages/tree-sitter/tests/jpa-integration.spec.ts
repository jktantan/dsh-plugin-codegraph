import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Structgraph from '@jktantan/dsh-plugin-structgraph-service'
import * as StructgraphTreeSitter from '../src/index.ts'
import { writeProject } from './fixture.ts'

const ORDER_ENTITY = [
  'package com.shop.order;',
  'import jakarta.persistence.*;',
  '@Entity',
  '@Table(name = "t_order")',
  'public class Order {',
  '  @Id private Long id;',
  '  @Column(name = "order_status") private String status;',
  '  @Column(name = "created_at") private LocalDateTime createdAt;',
  '  private BigDecimal amount;',
  '}',
].join('\n')

const ORDER_REPOSITORY = [
  'package com.shop.order;',
  'import org.springframework.data.jpa.repository.*;',
  'import org.springframework.data.repository.query.Param;',
  'public interface OrderRepository extends JpaRepository<Order, Long> {',
  '  List<Order> findByStatusAndAmountGreaterThanOrderByCreatedAtDesc(String status, BigDecimal amount);',
  '  @Query("select o from Order o where o.status = :status")',
  '  List<Order> search(@Param("status") String status);',
  '  @Query(value = "SELECT id, order_status FROM t_order WHERE order_status = \'PAID\'", nativeQuery = true)',
  '  List<Order> nativeSearch();',
  '}',
].join('\n')

const ORDER_SERVICE = [
  'package com.shop.order;',
  'public class OrderService {',
  '  private OrderRepository orderRepository;',
  '  public List<Order> active(String status, BigDecimal amount) {',
  '    return orderRepository.findByStatusAndAmountGreaterThanOrderByCreatedAtDesc(status, amount);',
  '  }',
  '}',
].join('\n')

async function indexedProject(files: Record<string, string>, config: Record<string, unknown>) {
  const root = await writeProject(files)
  const ctx = new Context()
  await ctx.plugin(Structgraph)
  await ctx.plugin(LocalFileSystem, {})
  await ctx.plugin(StructgraphTreeSitter, { watch: false, ...config })
  const report = await ctx.structgraph.index(root)
  const StructgraphSqlite = await import('../../sqlite/src/index.ts')
  await ctx.plugin(StructgraphSqlite)
  return { root, ctx, report }
}

describe('JPA and Spring Data graph end-to-end', () => {
  it('indexes JPA mappings and Spring Data queries into one queryable and impact-traversable graph', async () => {
    const { root, ctx } = await indexedProject({
      'src/main/java/com/shop/order/Order.java': ORDER_ENTITY,
      'src/main/java/com/shop/order/OrderRepository.java': ORDER_REPOSITORY,
      'src/main/java/com/shop/order/OrderService.java': ORDER_SERVICE,
    }, { sqlDatabases: [{ database: 'mysql', dialect: 'mysql', include: ['**'] }] })
    const mapping = await ctx.structgraph.query({ operation: 'mapping', projectRoot: root, limit: 20 })
    expect(mapping.totalTables).toBe(1)
    const table = mapping.tables[0]!
    expect(table.table).toBe('t_order')
    expect(table.tableId).toBe('table:mysql:t_order')
    expect(table.entities).toEqual([
      expect.objectContaining({ entityName: 'Order', source: 'annotation', filePath: 'src/main/java/com/shop/order/Order.java' }),
    ])
    const status = table.columns.find(item => item.column === 'order_status')!
    expect(status.fields).toEqual(expect.arrayContaining([expect.objectContaining({ fieldName: 'status', source: 'annotation' })]))
    expect(table.columns.find(item => item.column === 'amount')!.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ fieldName: 'amount', source: 'convention' }),
    ]))
    expect(mapping.gaps).toEqual([])
  })

  it('does not invent a gap for valid JPQL and reaches repository statements from a typed service field', async () => {
    const { root, ctx } = await indexedProject({
      'src/main/java/com/shop/order/Order.java': ORDER_ENTITY,
      'src/main/java/com/shop/order/OrderRepository.java': ORDER_REPOSITORY,
      'src/main/java/com/shop/order/OrderService.java': ORDER_SERVICE,
    }, { sqlDatabases: [{ database: 'mysql', dialect: 'mysql', include: ['**'] }] })
    const impact = await ctx.structgraph.query({ operation: 'impact', projectRoot: root, symbol: 'order_status', depth: 8, limit: 200 })
    const reached = impact.entries.map(entry => `${entry.node.kind}:${entry.node.name}`)
    expect(reached).toEqual(expect.arrayContaining([
      'statement:findByStatusAndAmountGreaterThanOrderByCreatedAtDesc',
      'statement:search',
      'statement:nativeSearch',
      'method:findByStatusAndAmountGreaterThanOrderByCreatedAtDesc',
      'method:search',
      'method:nativeSearch',
      'method:active',
    ]))
  })

  it('routes the configured jpaNaming policy through the index job', async () => {
    const record = ['package demo;', 'import jakarta.persistence.Entity;', '@Entity', 'public class SalesRecord {', '  private String orderNumber;', '}', ''].join('\n')
    const literal = await indexedProject({ 'src/SalesRecord.java': record }, { jpaNaming: 'literal' })
    const literalMapping = await literal.ctx.structgraph.query({ operation: 'mapping', projectRoot: literal.root, limit: 10 })
    expect(literalMapping.tables.map(table => table.table)).toEqual(['salesrecord'])
    expect(literalMapping.tables[0]!.columns.map(column => column.column)).toContain('ordernumber')
    const snake = await indexedProject({ 'src/SalesRecord.java': record }, {})
    const snakeMapping = await snake.ctx.structgraph.query({ operation: 'mapping', projectRoot: snake.root, limit: 10 })
    expect(snakeMapping.tables.map(table => table.table)).toEqual(['sales_record'])
    expect(snakeMapping.tables[0]!.columns.map(column => column.column)).toContain('order_number')
  })
})
