import { describe, expect, it } from 'vitest'
import type { GraphNode } from '../src/resolve.ts'
import { extractMyBatisData } from '../src/mybatis.ts'
import { scanJavaFile } from '../src/mybatis-java.ts'
import { parseDerivedQuery } from '../src/spring-data.ts'
import type { SqlDatabaseConfig } from '../src/sql-config.ts'

const MYSQL_CONFIG: SqlDatabaseConfig = {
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

function source(path: string, ...text: string[]) {
  return { path, language: path.endsWith('.java') ? 'java' : 'sql', text: text.join('\n') }
}

function lineOf(s: { text: string }, needle: string): number {
  const index = s.text.split('\n').findIndex(line => line.includes(needle))
  if (index < 0) throw new Error(`missing line: ${needle}`)
  return index + 1
}

function methodNode(s: { path: string; text: string }, owner: string, method: string, needle?: string): GraphNode {
  const line = lineOf(s, needle ?? `${method}(`)
  return codeNode(s.path, 'method', method, line, { qualifiedName: `${s.path}::${owner}.${method}` })
}

function fieldNode(s: { path: string; text: string }, owner: string, field: string, needle: string): GraphNode {
  const line = lineOf(s, needle)
  return codeNode(s.path, 'field', field, line, { qualifiedName: `${s.path}::${owner}.${field}` })
}

function classNode(s: { path: string; text: string }, owner: string, needle: string): GraphNode {
  return codeNode(s.path, 'class', owner, lineOf(s, needle), { qualifiedName: `${s.path}::${owner}` })
}

function edgesFor(data: ReturnType<typeof extractMyBatisData>, statementId: string, kind: string): string[] {
  return data.edges.filter(edge => edge.source === statementId && edge.kind === kind).map(edge => edge.target)
}

describe('JPA entity mapping', () => {
  const auditPath = 'src/main/java/com/shop/order/Auditable.java'
  const orderPath = 'src/main/java/com/shop/order/Order.java'
  const audit = source(auditPath, ...[
    'package com.shop.order;',
    'import jakarta.persistence.MappedSuperclass;',
    'import jakarta.persistence.Column;',
    '@MappedSuperclass',
    'public abstract class Auditable {',
    '  @Column(name = "created_at")',
    '  private LocalDateTime createdAt;',
    '  private String createdBy;',
    '}',
  ])
  const order = source(orderPath, ...[
    'package com.shop.order;',
    'import jakarta.persistence.*;',
    '@Entity',
    '@Table(name = "t_order")',
    'public class Order extends Auditable {',
    '  @Id',
    '  private Long id;',
    '  @Column(name = "order_status")',
    '  private String status;',
    '  private String remark;',
    '  @Transient',
    '  private String cache;',
    '  @ManyToOne',
    '  @JoinColumn(name = "customer_id")',
    '  private Customer customer;',
    '  @ManyToOne',
    '  @JoinColumn(name = JOIN_COLUMN)',
    '  private Customer owner;',
    '  @OneToOne(mappedBy = "order")',
    '  private Shipment shipment;',
    '  @OneToMany(mappedBy = "order")',
    '  private List<Item> items;',
    '  @Embedded',
    '  private Address address;',
    '}',
  ])

  it('maps @Entity tables, columns, transient skips, explicit join columns and @MappedSuperclass fields', () => {
    const nodes = [
      classNode(order, 'Order', 'public class Order'),
      fieldNode(order, 'Order', 'id', 'private Long id;'),
      fieldNode(order, 'Order', 'status', 'private String status;'),
      fieldNode(order, 'Order', 'remark', 'private String remark;'),
      fieldNode(order, 'Order', 'customer', 'private Customer customer;'),
      fieldNode(audit, 'Auditable', 'createdAt', 'private LocalDateTime createdAt;'),
      fieldNode(audit, 'Auditable', 'createdBy', 'private String createdBy;'),
    ]
    const data = extractMyBatisData([audit, order], nodes, 99)
    expect(data.nodes.filter(node => node.kind === 'table').map(node => node.qualifiedName)).toEqual(['t_order'])
    expect(data.nodes.filter(node => node.kind === 'column').map(node => node.name).sort()).toEqual([
      'created_at', 'created_by', 'customer_id', 'id', 'order_status', 'remark',
    ])
    const fieldEdge = (path: string, field: string, target: string) => data.edges.find(edge =>
      edge.source === nodes.find(node => node.filePath === path && node.name === field && node.kind === 'field')!.id
      && edge.target === target && edge.kind === 'maps')
    expect(fieldEdge(orderPath, 'status', 'column:default:t_order.order_status')).toMatchObject({ provenance: 'jpa-mapping', metadata: { source: 'annotation' } })
    expect(fieldEdge(orderPath, 'remark', 'column:default:t_order.remark')).toMatchObject({ provenance: 'jpa-mapping', metadata: { source: 'convention' } })
    expect(fieldEdge(orderPath, 'customer', 'column:default:t_order.customer_id')).toBeDefined()
    expect(fieldEdge(auditPath, 'createdAt', 'column:default:t_order.created_at')).toBeDefined()
    expect(fieldEdge(auditPath, 'createdBy', 'column:default:t_order.created_by')).toBeDefined()
    const classEdge = data.edges.find(edge => edge.source === nodes[0]!.id && edge.target === 'table:default:t_order' && edge.kind === 'maps')
    expect(classEdge).toMatchObject({ provenance: 'jpa-mapping' })
    expect(data.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'jpa_embedded_unsupported', symbol: 'Order.address' }),
      expect.objectContaining({ kind: 'entity_column_constant', symbol: 'Order.owner' }),
    ]))
  })

  it('applies the configured default naming policy only when no explicit annotation name exists', () => {
    const record = source('src/SalesRecord.java', ...[
      '@Entity',
      'public class SalesRecord {',
      '  private String orderNumber;',
      '}',
    ])
    const literal = extractMyBatisData([record], [], 1, undefined, 'literal')
    expect(literal.nodes.filter(node => node.kind === 'table').map(node => node.name)).toEqual(['salesrecord'])
    expect(literal.nodes.filter(node => node.kind === 'column').map(node => node.name)).toEqual(['ordernumber'])
    const snake = extractMyBatisData([record], [], 1, undefined, 'snake')
    expect(snake.nodes.filter(node => node.kind === 'table').map(node => node.name)).toEqual(['sales_record'])
    expect(snake.nodes.filter(node => node.kind === 'column').map(node => node.name)).toEqual(['order_number'])
  })
})

describe('Spring Data derived repository queries', () => {
  const entityPath = 'src/main/java/com/shop/order/Order.java'
  const repoPath = 'src/main/java/com/shop/order/OrderRepository.java'
  const order = source(entityPath, ...[
    'package com.shop.order;',
    'import jakarta.persistence.*;',
    '@Entity',
    '@Table(name = "t_order")',
    'public class Order {',
    '  @Id private Long id;',
    '  @Column(name = "order_status") private String status;',
    '  @Column(name = "created_at") private LocalDateTime createdAt;',
    '  private BigDecimal amount;',
    '  @Column(name = "customer_id") private String customerId;',
    '}',
  ])
  const repo = source(repoPath, ...[
    'package com.shop.order;',
    'import java.util.List;',
    'import org.springframework.data.jpa.repository.JpaRepository;',
    'public interface OrderRepository extends JpaRepository<Order, Long> {',
    '  List<Order> findByStatusAndAmountGreaterThanOrderByCreatedAtDesc(String status, BigDecimal amount);',
    '  long countByStatusIn(java.util.Collection<String> statuses);',
    '  boolean existsByStatus(String status);',
    '  void deleteAllByStatus(String status);',
    '  List<Order> findByGhost(String ghost);',
    '  List<Order> findTop3ByStatus(String status);',
    '}',
  ])
  const methods = ['findByStatusAndAmountGreaterThanOrderByCreatedAtDesc', 'countByStatusIn', 'existsByStatus', 'deleteAllByStatus', 'findByGhost', 'findTop3ByStatus']
  const nodes = methods.map(method => methodNode(repo, 'OrderRepository', method))
  const data = extractMyBatisData([order, repo], nodes, 7, MYSQL_CONFIG)
  const statement = (method: string) => data.nodes.find(node => node.kind === 'statement' && node.name === method)

  it('reads condition and OrderBy columns and writes for delete prefixes', () => {
    const search = statement('findByStatusAndAmountGreaterThanOrderByCreatedAtDesc')!
    expect(edgesFor(data, search.id, 'reads')).toEqual(expect.arrayContaining([
      'table:mysql:t_order', 'column:mysql:t_order.order_status', 'column:mysql:t_order.amount', 'column:mysql:t_order.created_at',
    ]))
    expect(edgesFor(data, search.id, 'writes')).toEqual([])
    const count = statement('countByStatusIn')!
    expect(edgesFor(data, count.id, 'reads')).toEqual(expect.arrayContaining(['table:mysql:t_order', 'column:mysql:t_order.order_status']))
    const exists = statement('existsByStatus')!
    expect(edgesFor(data, exists.id, 'reads')).toEqual(expect.arrayContaining(['table:mysql:t_order', 'column:mysql:t_order.order_status']))
    const remove = statement('deleteAllByStatus')!
    expect(edgesFor(data, remove.id, 'writes')).toContain('table:mysql:t_order')
    expect(edgesFor(data, remove.id, 'reads')).toContain('column:mysql:t_order.order_status')
  })

  it('links repository methods to statements with spring-data provenance', () => {
    const search = statement('findByStatusAndAmountGreaterThanOrderByCreatedAtDesc')!
    expect(data.edges).toContainEqual(expect.objectContaining({
      source: nodes[0]!.id, target: search.id, kind: 'calls', provenance: 'spring-data', metadata: { source: 'derived-query' },
    }))
  })

  it('reports unknown properties and unsupported Top/First limits without guessing columns', () => {
    const ghost = statement('findByGhost')!
    expect(edgesFor(data, ghost.id, 'reads')).not.toContain('column:mysql:t_order.ghost')
    expect(data.edges.some(edge => edge.target.includes('ghost'))).toBe(false)
    expect(data.gaps).toContainEqual(expect.objectContaining({ kind: 'spring_data_unknown_property', detail: expect.stringContaining('ghost') }))
    expect(statement('findTop3ByStatus')).toBeUndefined()
    expect(data.gaps).toContainEqual(expect.objectContaining({ kind: 'spring_data_unsupported_query', detail: expect.stringContaining('Top') }))
  })
})

describe('Spring Data @Query extraction', () => {
  const entityPath = 'src/main/java/com/shop/order/Order.java'
  const repoPath = 'src/main/java/com/shop/order/OrderRepository.java'
  const order = source(entityPath, ...[
    'package com.shop.order;',
    'import jakarta.persistence.*;',
    '@Entity',
    '@Table(name = "t_order")',
    'public class Order {',
    '  @Id private Long id;',
    '  @Column(name = "order_status") private String status;',
    '  @Column(name = "created_at") private LocalDateTime createdAt;',
    '  private BigDecimal amount;',
    '  @Column(name = "customer_id") private String customerId;',
    '}',
  ])
  const repo = source(repoPath, ...[
    'package com.shop.order;',
    'import java.util.List;',
    'import org.springframework.data.jpa.repository.*;',
    'public interface OrderRepository extends JpaRepository<Order, Long> {',
    '  @Query("select o from Order o where o.status = :status and o.amount >= :min order by o.createdAt desc")',
    '  List<Order> search(String status, BigDecimal min);',
    '  @Query("select o.id, o.status from Order o where lower(o.customerId) like :q")',
    '  List<Order> summary(String q);',
    '  @Modifying',
    '  @Query("update Order o set o.status = :status, o.amount = o.amount + 1 where o.id = :id")',
    '  int updateStatus(Long id, String status);',
    '  @Modifying',
    '  @Query("delete from Order o where o.status = :status")',
    '  int deleteByStatus(String status);',
    '  @Query("select o from Order o join o.items i")',
    '  List<Order> withItems();',
    '  @Query("select o from Order o where o.ghost = :x")',
    '  List<Order> ghost(String x);',
    '  @Query("select o from Order o where o.id in (select x.id from Order x)")',
    '  List<Order> nested();',
    '  @Query("select o from Order o where o.status = ?#{[0]}")',
    '  List<Order> spel(String status);',
    '  String JPQL_TEXT = "select o from Order o";',
    '  @Query(JPQL_TEXT)',
    '  List<Order> constant();',
    '  @Query(value = "SELECT id, order_status FROM t_order WHERE order_status = \'PAID\'", nativeQuery = true)',
    '  List<Order> nativeSearch();',
    '}',
  ])
  const methods = ['search', 'summary', 'updateStatus', 'deleteByStatus', 'withItems', 'ghost', 'nested', 'spel', 'constant', 'nativeSearch']
  const nodes = methods.map(method => {
    const line = lineOf(repo, `${method}(`) - 1
    return codeNode(repoPath, 'method', method, line, { qualifiedName: `${repoPath}::OrderRepository.${method}` })
  })
  const data = extractMyBatisData([order, repo], nodes, 8, MYSQL_CONFIG)
  const statement = (method: string) => data.nodes.find(node => node.kind === 'statement' && node.name === method)
  const table = 'table:mysql:t_order'

  it('parses single-entity JPQL SELECT with paths, functions, parameters and ORDER BY', () => {
    const search = statement('search')!
    expect(edgesFor(data, search.id, 'reads')).toEqual(expect.arrayContaining([table, 'column:mysql:t_order.order_status', 'column:mysql:t_order.amount', 'column:mysql:t_order.created_at']))
    expect(edgesFor(data, search.id, 'writes')).toEqual([])
    const summary = statement('summary')!
    expect(edgesFor(data, summary.id, 'reads')).toEqual(expect.arrayContaining([table, 'column:mysql:t_order.id', 'column:mysql:t_order.order_status', 'column:mysql:t_order.customer_id']))
    expect(data.edges).toContainEqual(expect.objectContaining({ source: nodes[0]!.id, target: search.id, kind: 'calls', provenance: 'spring-data', metadata: { source: 'query-annotation' } }))
  })

  it('parses JPQL UPDATE assigned columns and DELETE predicates', () => {
    const update = statement('updateStatus')!
    expect(edgesFor(data, update.id, 'writes')).toEqual(expect.arrayContaining([table, 'column:mysql:t_order.order_status', 'column:mysql:t_order.amount']))
    expect(edgesFor(data, update.id, 'reads')).toEqual(expect.arrayContaining(['column:mysql:t_order.amount', 'column:mysql:t_order.id']))
    const remove = statement('deleteByStatus')!
    expect(edgesFor(data, remove.id, 'writes')).toContain(table)
    expect(edgesFor(data, remove.id, 'reads')).toContain('column:mysql:t_order.order_status')
  })

  it('rejects JOIN, subqueries and unknown properties as whole-statement gaps', () => {
    const joined = statement('withItems')!
    expect(edgesFor(data, joined.id, 'reads')).toEqual([])
    expect(edgesFor(data, joined.id, 'writes')).toEqual([])
    expect(data.gaps).toContainEqual(expect.objectContaining({ kind: 'jpql_join_unsupported', symbol: 'search'.length ? 'withItems' : '' }))
    const ghost = statement('ghost')!
    expect(edgesFor(data, ghost.id, 'reads')).toEqual([])
    expect(edgesFor(data, ghost.id, 'writes')).toEqual([])
    expect(data.gaps).toContainEqual(expect.objectContaining({ kind: 'jpql_unknown_property', detail: expect.stringContaining('ghost') }))
    const nested = statement('nested')!
    expect(edgesFor(data, nested.id, 'reads')).toEqual([])
    expect(edgesFor(data, nested.id, 'writes')).toEqual([])
    expect(data.gaps).toContainEqual(expect.objectContaining({ kind: 'jpql_subquery_unsupported', symbol: 'nested' }))
  })

  it('routes native queries through the dialect parser and skips dynamic or constant JPQL with gaps', () => {
    const nativeStatement = statement('nativeSearch')!
    expect(edgesFor(data, nativeStatement.id, 'reads')).toEqual(expect.arrayContaining([table, 'column:mysql:t_order.id', 'column:mysql:t_order.order_status']))
    expect(data.edges).toContainEqual(expect.objectContaining({ source: nativeStatement.id, target: table, kind: 'reads', provenance: 'spring-data', metadata: expect.objectContaining({ database: 'mysql', dialect: 'mysql' }) }))
    expect(statement('spel')).toBeUndefined()
    expect(data.gaps).toContainEqual(expect.objectContaining({ kind: 'spring_query_dynamic', symbol: 'spel' }))
    expect(statement('constant')).toBeUndefined()
    expect(data.gaps).toContainEqual(expect.objectContaining({ kind: 'spring_query_constant', symbol: 'constant' }))
  })
})

describe('Spring Data repository detection', () => {
  it('does not turn an unannotated class into a JPA entity through a repository generic', () => {
    const target = source('src/com/shop/User.java', ...[
      'package com.shop;',
      'public class User {',
      '  private String name;',
      '}',
    ])
    const repo = source('src/com/shop/UserRepository.java', ...[
      'package com.shop;',
      'import org.springframework.data.jpa.repository.JpaRepository;',
      'public interface UserRepository extends JpaRepository<User, Long> {',
      '  User findByName(String name);',
      '}',
    ])
    const nodes = [methodNode(repo, 'UserRepository', 'findByName')]
    const data = extractMyBatisData([target, repo], nodes, 1)
    expect(data.nodes.some(node => node.kind === 'statement' || node.kind === 'table' || node.kind === 'column')).toBe(false)
    expect(data.gaps).toContainEqual(expect.objectContaining({ kind: 'repository_entity_unresolved', symbol: 'UserRepository' }))
  })
})

describe('Spring Data typed repository fields', () => {
  it('links a service call through a field declared as the repository interface', () => {
    const entityPath = 'src/main/java/com/shop/order/Order.java'
    const repoPath = 'src/main/java/com/shop/order/OrderRepository.java'
    const servicePath = 'src/main/java/com/shop/order/OrderService.java'
    const order = source(entityPath, ...[
      'package com.shop.order;',
      '@Entity',
      'public class Order {',
      '  @Id private Long id;',
      '  private String status;',
      '}',
    ])
    const repo = source(repoPath, ...[
      'package com.shop.order;',
      'import org.springframework.data.jpa.repository.JpaRepository;',
      'public interface OrderRepository extends JpaRepository<Order, Long> {',
      '  List<Order> findByStatus(String status);',
      '}',
    ])
    const service = source(servicePath, ...[
      'package com.shop.order;',
      'public class OrderService {',
      '  private OrderRepository orderRepository;',
      '  public List<Order> active(String status) {',
      '    return orderRepository.findByStatus(status);',
      '  }',
      '}',
    ])
    const nodes = [methodNode(repo, 'OrderRepository', 'findByStatus'), methodNode(service, 'OrderService', 'active')]
    const data = extractMyBatisData([order, repo, service], nodes, 1)
    const statement = data.nodes.find(node => node.kind === 'statement' && node.name === 'findByStatus')
    expect(statement).toBeDefined()
    expect(data.edges).toContainEqual(expect.objectContaining({
      source: nodes[1]!.id,
      target: nodes[0]!.id,
      kind: 'calls',
      provenance: 'spring-data',
      metadata: { source: 'repository-field' },
    }))
  })
})

describe('Spring Data conservative resolution', () => {
  it('records a dynamic native query as a gap without creating a statement', () => {
    const entity = source('src/main/java/com/shop/Order.java', ...[
      'package com.shop;',
      '@Entity',
      '@Table(name = "t_order")',
      'public class Order {',
      '  @Id private Long id;',
      '  private String status;',
      '}',
    ])
    const repo = source('src/main/java/com/shop/OrderRepository.java', ...[
      'package com.shop;',
      'import org.springframework.data.jpa.repository.JpaRepository;',
      'public interface OrderRepository extends JpaRepository<Order, Long> {',
      '  @Query(value = "select id from t_order where status = :#{#status}", nativeQuery = true)',
      '  List<Order> dynamicNative(String status);',
      '}',
    ])
    const nodes = [methodNode(repo, 'OrderRepository', 'dynamicNative')]
    const data = extractMyBatisData([entity, repo], nodes, 9, MYSQL_CONFIG)
    expect(data.nodes.some(node => node.kind === 'statement')).toBe(false)
    expect(data.gaps).toContainEqual(expect.objectContaining({ kind: 'spring_query_dynamic', symbol: 'dynamicNative' }))
    expect(data.edges.some(edge => edge.kind === 'calls' && edge.metadata?.source === 'native-query')).toBe(false)
  })

  it('resolves JPQL entity names inside the repository database group only', () => {
    const config: SqlDatabaseConfig = {
      rules: [
        { database: 'a', dialect: 'mysql', include: ['a/**'] },
        { database: 'b', dialect: 'mysql', include: ['b/**'] },
      ],
      defaultDatabase: 'default',
    }
    const entityA = source('a/com/shop/a/Order.java', ...[
      'package com.shop.a;',
      '@Entity',
      '@Table(name = "orders_a")',
      'public class Order {',
      '  @Id private Long id;',
      '  @Column(name = "order_status") private String status;',
      '}',
    ])
    const entityB = source('b/com/shop/b/Order.java', ...[
      'package com.shop.b;',
      '@Entity',
      '@Table(name = "orders_b")',
      'public class Order {',
      '  @Id private Long id;',
      '  @Column(name = "order_status") private String status;',
      '}',
    ])
    const repo = source('a/com/shop/a/OrderRepository.java', ...[
      'package com.shop.a;',
      'import org.springframework.data.jpa.repository.JpaRepository;',
      'public interface OrderRepository extends JpaRepository<Order, Long> {',
      '  @Query("select o from Order o where o.status = :status")',
      '  List<Order> search(String status);',
      '}',
    ])
    const nodes = [methodNode(repo, 'OrderRepository', 'search')]
    const data = extractMyBatisData([entityA, entityB, repo], nodes, 9, config)
    const search = data.nodes.find(node => node.kind === 'statement' && node.name === 'search')!
    expect(search).toBeDefined()
    expect(edgesFor(data, search.id, 'reads')).toEqual(expect.arrayContaining(['table:a:orders_a', 'column:a:orders_a.order_status']))
    expect(edgesFor(data, search.id, 'reads').some(id => id.includes('orders_b'))).toBe(false)
    expect(data.gaps.some(gap => gap.kind === 'jpql_ambiguous_entity')).toBe(false)
  })

  it('does not guess a JPQL entity from @Entity with a non-literal name', () => {
    const entity = source('src/com/shop/ConstNamed.java', ...[
      'package com.shop;',
      '@Entity(name = ENTITY_NAME)',
      '@Table(name = "t_const")',
      'public class ConstNamed {',
      '  public static final String ENTITY_NAME = "RenamedOrder";',
      '  @Id private Long id;',
      '  private String status;',
      '}',
    ])
    const repo = source('src/com/shop/ConstNamedRepository.java', ...[
      'package com.shop;',
      'import org.springframework.data.jpa.repository.JpaRepository;',
      'public interface ConstNamedRepository extends JpaRepository<ConstNamed, Long> {',
      '  @Query("select c from com.shop.ConstNamed c where c.status = :status")',
      '  List<ConstNamed> byFqn(String status);',
      '}',
    ])
    const nodes = [methodNode(repo, 'ConstNamedRepository', 'byFqn')]
    const data = extractMyBatisData([entity, repo], nodes, 9, MYSQL_CONFIG)
    const byFqn = data.nodes.find(node => node.kind === 'statement' && node.name === 'byFqn')!
    expect(byFqn).toBeDefined()
    expect(edgesFor(data, byFqn.id, 'reads')).toEqual([])
    expect(data.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'entity_name_constant' }),
      expect.objectContaining({ kind: 'jpql_unknown_entity', symbol: 'byFqn' }),
    ]))
  })

  it('scans supertypes after a generic wildcard bound', () => {
    const info = scanJavaFile('src/MixedRepository.java', [
      'package com.shop;',
      'interface MixedRepository extends JpaRepository<Order, ? extends Serializable>, CustomRepository<Order> {}',
    ].join('\n'))
    const cls = info.classes[0]!
    expect(cls.supertypes.map(supertype => supertype.name)).toEqual(['JpaRepository', 'CustomRepository'])
    expect(cls.supertypes[0]!.typeArguments[1]!.name).toBe('?')
  })

  it('does not treat a local Repository interface as Spring Data', () => {
    const entity = source('src/com/acme/Order.java', ...[
      'package com.acme;',
      '@Entity',
      'public class Order {',
      '  @Id private Long id;',
      '  private String status;',
      '}',
    ])
    const local = source('src/com/acme/Repository.java', ...[
      'package com.acme;',
      'public interface Repository<T, ID> { T findOne(ID id); }',
    ])
    const repo = source('src/com/acme/OrderRepository.java', ...[
      'package com.acme;',
      'public interface OrderRepository extends Repository<Order, Long> {',
      '  List<Order> findByStatus(String status);',
      '}',
    ])
    const nodes = [methodNode(repo, 'OrderRepository', 'findByStatus')]
    const data = extractMyBatisData([entity, local, repo], nodes, 9, MYSQL_CONFIG)
    expect(data.nodes.some(node => node.kind === 'statement')).toBe(false)
    expect(data.gaps.some(gap => gap.kind.startsWith('repository_') || gap.kind.startsWith('spring_data_'))).toBe(false)
  })

  it('accepts a fully qualified standard Spring Data supertype without an import', () => {
    const entity = source('src/com/acme/Order.java', ...[
      'package com.acme;',
      '@Entity',
      '@Table(name = "t_order")',
      'public class Order {',
      '  @Id private Long id;',
      '  @Column(name = "order_status") private String status;',
      '}',
    ])
    const repo = source('src/com/acme/OrderRepository.java', ...[
      'package com.acme;',
      'public interface OrderRepository extends org.springframework.data.jpa.repository.JpaRepository<Order, Long> {',
      '  List<Order> findByStatus(String status);',
      '}',
    ])
    const nodes = [methodNode(repo, 'OrderRepository', 'findByStatus')]
    const data = extractMyBatisData([entity, repo], nodes, 9, MYSQL_CONFIG)
    const statement = data.nodes.find(node => node.kind === 'statement' && node.name === 'findByStatus')
    expect(statement).toBeDefined()
    expect(edgesFor(data, statement!.id, 'reads')).toEqual(expect.arrayContaining(['table:mysql:t_order', 'column:mysql:t_order.order_status']))
  })

  it('does not derive a query from an unresolved table name', () => {
    const entity = source('src/com/acme/Account.java', ...[
      'package com.acme;',
      'import jakarta.persistence.*;',
      '@Entity',
      '@Table(name = TABLE_NAME)',
      'public class Account {',
      '  @Id private Long id;',
      '  private String status;',
      '}',
    ])
    const repo = source('src/com/acme/AccountRepository.java', ...[
      'package com.acme;',
      'import org.springframework.data.jpa.repository.JpaRepository;',
      'public interface AccountRepository extends JpaRepository<Account, Long> {',
      '  List<Account> findByStatus(String status);',
      '}',
    ])
    const nodes = [methodNode(repo, 'AccountRepository', 'findByStatus')]
    const data = extractMyBatisData([entity, repo], nodes, 9, MYSQL_CONFIG)
    expect(data.gaps.some(gap => gap.kind === 'entity_table_constant')).toBe(true)
    expect(data.nodes.some(node => node.kind === 'statement' && node.name === 'findByStatus')).toBe(false)
    expect(data.edges.some(edge => edge.kind === 'reads' && (edge.target.startsWith('table:') || edge.target.startsWith('column:')))).toBe(false)
  })

  it('requires a literal nativeQuery flag before choosing the SQL parser', () => {
    const entity = source('src/com/acme/User.java', ...[
      'package com.acme;',
      'import jakarta.persistence.*;',
      '@Entity(name = "User")',
      '@Table(name = "account")',
      'public class User {',
      '  @Id private Long id;',
      '  private String name;',
      '}',
    ])
    const repo = source('src/com/acme/UserRepository.java', ...[
      'package com.acme;',
      'import org.springframework.data.jpa.repository.JpaRepository;',
      'import org.springframework.data.jpa.repository.Query;',
      'public interface UserRepository extends JpaRepository<User, Long> {',
      '  @Query(value = "select a from User a where a.name = :name", nativeQuery = false)',
      '  User findJpql(String name);',
      '  @Query(value = "SELECT * FROM User WHERE name = ?1", nativeQuery = NATIVE)',
      '  List<User> lookup(String name);',
      '}',
    ])
    const nodes = [
      methodNode(repo, 'UserRepository', 'findJpql'),
      methodNode(repo, 'UserRepository', 'lookup'),
    ]
    const data = extractMyBatisData([entity, repo], nodes, 9, MYSQL_CONFIG)
    const statement = data.nodes.find(node => node.kind === 'statement' && node.name === 'findJpql')
    expect(statement).toBeDefined()
    expect(edgesFor(data, statement!.id, 'reads')).toEqual(expect.arrayContaining(['table:mysql:account', 'column:mysql:account.name']))
    expect(data.nodes.some(node => node.kind === 'statement' && node.name === 'lookup')).toBe(false)
    expect(data.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'spring_query_constant', symbol: 'lookup', database: 'mysql', dialect: 'mysql',
      }),
    ]))
    expect(data.gaps.some(gap => gap.symbol === 'findJpql')).toBe(false)
    expect(data.edges.some(edge => edge.kind === 'reads' && edge.target.startsWith('column:mysql:user.'))).toBe(false)
  })

  it('derives queries whose property names end in acronyms', () => {
    const entity = source('src/com/acme/User.java', ...[
      'package com.acme;',
      'import jakarta.persistence.*;',
      '@Entity',
      '@Table(name = "app_user")',
      'public class User {',
      '  @Id private Long id;',
      '  private String userID;',
      '  private String isbn;',
      '  private String title;',
      '  private String status;',
      '  private String name;',
      '  private Instant createdAt;',
      '}',
    ])
    const methods = [
      'List<User> findByUserIDAndName(String userID, String name);',
      'List<User> findByISBNOrTitle(String isbn, String title);',
      'long deleteByUserIDAndStatus(String userID, String status);',
      'List<User> findURLByUserIDOrderByCreatedAtDesc(String userID);',
    ]
    const repo = source('src/com/acme/UserRepository.java', ...[
      'package com.acme;',
      'import org.springframework.data.jpa.repository.JpaRepository;',
      'public interface UserRepository extends JpaRepository<User, Long> {',
      ...methods.map(method => '  ' + method),
      '}',
    ])
    const nodes = [
      methodNode(repo, 'UserRepository', 'findByUserIDAndName'),
      methodNode(repo, 'UserRepository', 'findByISBNOrTitle'),
      methodNode(repo, 'UserRepository', 'deleteByUserIDAndStatus'),
      methodNode(repo, 'UserRepository', 'findURLByUserIDOrderByCreatedAtDesc'),
    ]
    const data = extractMyBatisData([entity, repo], nodes, 9, MYSQL_CONFIG)
    const readsFor = (name: string) => {
      const statement = data.nodes.find(node => node.kind === 'statement' && node.name === name)
      expect(statement).toBeDefined()
      return edgesFor(data, statement!.id, 'reads')
    }
    expect(readsFor('findByUserIDAndName')).toEqual(expect.arrayContaining([
      'column:mysql:app_user.user_id', 'column:mysql:app_user.name',
    ]))
    expect(readsFor('findByISBNOrTitle')).toEqual(expect.arrayContaining([
      'column:mysql:app_user.isbn', 'column:mysql:app_user.title',
    ]))
    expect(readsFor('deleteByUserIDAndStatus')).toEqual(expect.arrayContaining([
      'column:mysql:app_user.user_id', 'column:mysql:app_user.status',
    ]))
    const deleteStatement = data.nodes.find(node => node.kind === 'statement' && node.name === 'deleteByUserIDAndStatus')!
    expect(edgesFor(data, deleteStatement.id, 'writes')).toEqual(['table:mysql:app_user'])
    expect(readsFor('findURLByUserIDOrderByCreatedAtDesc')).toEqual(expect.arrayContaining([
      'column:mysql:app_user.user_id', 'column:mysql:app_user.created_at',
    ]))
    expect(data.gaps.filter(gap => gap.kind.startsWith('spring_data_'))).toEqual([])
  })

  it('only claims an OrderBy property when its direction or end is well-formed', () => {
    const invalid = parseDerivedQuery('findByStatusOrderByNameFoo', ['status', 'name'])
    expect(invalid.plan?.properties).toEqual(['status'])
    expect(invalid.issues.length).toBeGreaterThan(0)
    const valid = parseDerivedQuery('findByStatusOrderByNameDesc', ['status', 'name'])
    expect(valid.issues).toEqual([])
    expect(valid.plan?.properties).toEqual(['status', 'name'])
  })
})
