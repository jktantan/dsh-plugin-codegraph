import { describe, expect, it } from 'vitest'
import { parseMapperXml } from '../src/mybatis-xml.ts'

describe('parseMapperXml coverage: decoding and attributes', () => {
  it('decodes named and numeric entities in text and single-quoted attributes', () => {
    const xml = [
      '<mapper namespace="demo.Mapper">',
      '  <select id="one" resultType="  " parameterType=" Order ">',
      '    select &lt;a&gt; &amp; &quot;b&quot; &apos;c&apos; &#x41; &#66; from t',
      "    where x = 'single' and y = &lt;end&gt;",
      '  </select>',
      '</mapper>',
    ].join('\n')
    const parsed = parseMapperXml('Mapper.xml', xml)
    expect(parsed.namespace).toBe('demo.Mapper')
    expect(parsed.gaps).toEqual([])
    expect(parsed.statements).toHaveLength(1)
    const statement = parsed.statements[0]!
    expect(statement.sql).toContain('select <a> & "b" \'c\' A B from t')
    expect(statement.sql).toContain("x = 'single' and y = <end>")
    expect(statement.resultType).toBeUndefined()
    expect(statement.parameterType).toBe('Order')
    expect(statement.dynamic).toBe(false)
  })

  it('decodes single-quoted attributes', () => {
    const parsed = parseMapperXml('a.xml', "<mapper namespace='demo.Mapper'><select id='s'>select 1</select></mapper>")
    expect(parsed.namespace).toBe('demo.Mapper')
    expect(parsed.statements).toHaveLength(1)
    expect(parsed.statements[0]!.id).toBe('s')
  })

  it('handles cdata, comments, processing instructions, doctype and self-closing tags', () => {
    const xml = [
      '<?xml version="1.0"?>',
      '<!DOCTYPE mapper PUBLIC "x">',
      '<!-- top comment -->',
      '<mapper namespace="demo.Mapper">',
      '  <!-- inner -->',
      '  <select id="s" resultType="Order" parameterType="Long">',
      '    <![CDATA[select * from t where a < 1 &amp; b > 2]]>',
      '    tail text',
      '  </select>',
      '  <sql id="frag" databaseId="mysql"><![CDATA[x < y]]></sql>',
      '  <sql id="blankdbb" databaseId=" ">z</sql>',
      '  <sql databaseId="mysql">no id</sql>',
      '  <cache />',
      '  <cache-ref namespace="other" />',
      '</mapper>',
      '   ',
    ].join('\n')
    const parsed = parseMapperXml('Mapper.xml', xml)
    expect(parsed.statements).toHaveLength(1)
    const sql = parsed.statements[0]!.sql
    expect(sql).toContain('select * from t where a < 1 &amp; b > 2')
    expect(sql).toContain('tail text')
    expect(parsed.statements[0]!.resultType).toBe('Order')
    expect(parsed.statements[0]!.parameterType).toBe('Long')
    expect(parsed.fragments).toEqual(['frag', 'blankdbb'])
    expect(parsed.gaps).toEqual([
      expect.objectContaining({ kind: 'unsupported_sql_database_id', line: 10, symbol: 'frag' }),
      expect.objectContaining({ kind: 'unsupported_sql_database_id', line: 12 }),
      expect.objectContaining({ kind: 'missing_fragment_id', line: 12 }),
    ])
  })
})

describe('parseMapperXml coverage: flattening dynamic tags', () => {
  it('flattens where, set, trim, choose, foreach, bind, selectkey and unknown tags', () => {
    const xml = [
      '<mapper namespace="demo.Mapper">',
      '  <select id="all">',
      '    select * from t',
      '    <where><if test="a">and a = 1</if></where>',
      '    <set><if test="b">b = 2,</if></set>',
      '    <trim prefix="(" suffix=")" prefixOverrides="x"><choose><when test="c">c</when><otherwise>d</otherwise></choose></trim>',
      '    <trim prefix="" suffix=""><if test="e">e</if></trim>',
      '    <trim>plain</trim>',
      '    <foreach collection="ids" item="id" open="(" close=")" separator=",">#{id}</foreach>',
      '    <foreach collection="ids2" item="id2">#{id2}</foreach>',
      '    <bind name="p" value="%x%"/>',
      '    <selectKey keyProperty="id" order="BEFORE">select 1</selectKey>',
      '    <mystery>m</mystery>',
      '  </select>',
      '  <select id="multiline">',
      '    select a',
      '    <if test="x">,',
      '    b,',
      '    c</if>',
      '    from t',
      '  </select>',
      '</mapper>',
    ].join('\n')
    const parsed = parseMapperXml('Mapper.xml', xml)
    expect(parsed.gaps.filter(g => g.kind === 'xml_parse_error')).toEqual([])
    const all = parsed.statements[0]!
    expect(all.dynamic).toBe(true)
    expect(all.sql).toContain('WHERE')
    expect(all.sql).toContain('and a = 1')
    expect(all.sql).toContain('SET')
    expect(all.sql).toContain('b = 2,')
    expect(all.sql).toContain('( cd )')
    expect(all.sql).toContain('c')
    expect(all.sql).toContain('d')
    expect(all.sql).toContain(' )')
    expect(all.sql).toContain('e')
    expect(all.sql).toContain('plain')
    expect(all.sql).toContain('(#{id})')
    expect(all.sql).toContain('#{id2}')
    expect(all.sql).toContain('m')
    expect(all.sql).not.toContain('%x%')
    expect(all.sql).not.toContain('select 1')
    const kinds = parsed.gaps.map(g => g.kind)
    expect(kinds.filter(k => k === 'dynamic_sql').length).toBeGreaterThanOrEqual(5)
    expect(parsed.gaps).toContainEqual(expect.objectContaining({ kind: 'unknown_xml_tag', detail: expect.stringContaining('<mystery>') }))
    const multiline = parsed.statements[1]!
    expect(multiline.possibleLines.has(3)).toBe(true)
    expect(multiline.possibleLines.has(4)).toBe(true)
    expect(multiline.possibleLines.has(1)).toBe(false)
  })

  it('reports include problems (databaseId, missing refid, unknown fragment, cycle) and expands valid includes', () => {
    const xml = [
      '<mapper namespace="demo.Mapper">',
      '  <sql id="base">id, name</sql>',
      '  <sql id="wrap"><include refid="base"/>, extra</sql>',
      '  <sql id="self"><include refid="self"/></sql>',
      '  <select id="s">select <include refid="wrap"/> <include refid="base" databaseId="mysql"/> <include refid="missing"/> <include/></select>',
      '  <select id="cyc">select <include refid="self"/></select>',
      '</mapper>',
    ].join('\n')
    const parsed = parseMapperXml('Mapper.xml', xml)
    expect(parsed.statements[0]!.sql).toBe('select id, name, extra id, name  ')
    expect(parsed.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'unsupported_sql_database_id', line: 5, symbol: 's' }),
      expect.objectContaining({ kind: 'missing_include', line: 5, symbol: 's' }),
      expect.objectContaining({ kind: 'missing_include_refid', line: 5, symbol: 's' }),
      expect.objectContaining({ kind: 'include_cycle', line: 4, symbol: 'cyc' }),
    ]))
  })
})

describe('parseMapperXml coverage: malformed XML and root validation', () => {
  it('reports bare < text, unexpected closing tags, unclosed tags and unterminated markup', () => {
    expect(parseMapperXml('a.xml', '<mapper namespace="n">select a < b</mapper>').gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'xml_parse_error', detail: 'unexpected text or unclosed tag near: select a < b' }),
    ]))
    const mismatch = parseMapperXml('a.xml', '<mapper namespace="n"><select id="s"><if>a</select></mapper>')
    expect(mismatch.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'xml_parse_error', detail: 'unclosed tag <if> before </select>' }),
    ]))
    const stray = parseMapperXml('a.xml', '<mapper namespace="n"></select></mapper>')
    expect(stray.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'xml_parse_error', detail: 'unexpected closing tag </select>' }),
    ]))
    const unterminated = parseMapperXml('a.xml', '<mapper namespace="n"><select id="s">text <if a="1"')
    expect(unterminated.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'xml_parse_error', detail: 'unterminated tag or markup near end of file' }),
      expect.objectContaining({ kind: 'xml_parse_error', detail: 'unclosed tag <mapper>' }),
      expect.objectContaining({ kind: 'xml_parse_error', detail: 'unclosed tag <select>' }),
    ]))
    const tailText = parseMapperXml('a.xml', '<mapper namespace="n"><select id="s">body</select></mapper> tail')
    expect(tailText.gaps).toEqual([])
    expect(tailText.statements[0]!.sql).toBe('body')
  })

  it('reports missing roots, unsupported roots and missing namespaces', () => {
    expect(parseMapperXml('a.xml', '  <!-- only comment -->  ')).toMatchObject({
      namespace: null, statements: [], fragments: [], resultMaps: [],
      gaps: [expect.objectContaining({ kind: 'xml_parse_error', detail: 'no root element' })],
    })
    expect(parseMapperXml('a.xml', '<configuration/>')).toMatchObject({
      namespace: null,
      gaps: [expect.objectContaining({ kind: 'unsupported_xml_root', detail: 'root element is <configuration>, not a MyBatis <mapper>' })],
    })
    const noNs = parseMapperXml('a.xml', '<mapper namespace="   "></mapper>')
    expect(noNs.namespace).toBeNull()
    expect(noNs.gaps).toEqual([expect.objectContaining({ kind: 'missing_mapper_namespace' })])
  })
})

describe('parseMapperXml coverage: mapper children validation', () => {
  it('validates sql fragments and result maps', () => {
    const xml = [
      '<mapper namespace="demo.Mapper">',
      '  <sql>no id</sql>',
      '  <sql id="f">a</sql>',
      '  <sql id="f">b</sql>',
      '  <resultMap id="" type="T">',
      '    <id column="id" property="id"/>',
      '  </resultMap>',
      '  <resultMap id="r" type="">',
      '    <id column="id" property="id"/>',
      '  </resultMap>',
      '  <resultMap id="good" type="demo.Order" extends="base">',
      '    <id column="id" property="id"/>',
      '    <result column="name" property="name"/>',
      '    <result column="" property="x"/>',
      '    <result column="x" property=""/>',
      '    <result column="x"/>',
      '    <result property="y"/>',
      '    <association property="child" javaType="Child"/>',
      '    <collection property="items" ofType="Item"/>',
      '    <unknown/>',
      '  </resultMap>',
      '  <resultMap id="bare" type="demo.Bare"/>',
      '</mapper>',
    ].join('\n')
    const parsed = parseMapperXml('Mapper.xml', xml)
    expect(parsed.fragments).toEqual(['f'])
    expect(parsed.resultMaps).toHaveLength(2)
    expect(parsed.resultMaps[0]!.id).toBe('good')
    expect(parsed.resultMaps[0]!.extendsId).toBe('base')
    expect(parsed.resultMaps[0]!.mappings).toEqual([
      { column: 'id', property: 'id', line: 12 },
      { column: 'name', property: 'name', line: 13 },
    ])
    expect(parsed.resultMaps[1]!.extendsId).toBeUndefined()
    expect(parsed.resultMaps[1]!.id).toBe('bare')
    const kinds = parsed.gaps.map(g => g.kind)
    expect(kinds).toEqual(expect.arrayContaining([
      'missing_fragment_id', 'duplicate_fragment_id', 'invalid_result_map', 'invalid_result_mapping', 'nested_result_map',
    ]))
    expect(parsed.gaps.filter(g => g.kind === 'invalid_result_map')).toHaveLength(2)
    expect(parsed.gaps.filter(g => g.kind === 'invalid_result_mapping')).toHaveLength(4)
    expect(parsed.gaps.filter(g => g.kind === 'nested_result_map')).toHaveLength(2)
  })

  it('validates statements, databaseId variants, duplicates and unknown top-level tags', () => {
    const xml = [
      '<mapper namespace="demo.Mapper">',
      '  <select>no id</select>',
      '  <insert id="">empty id</insert>',
      '  <update id="u">update t set a = 1</update>',
      '  <update id="u">duplicate</update>',
      '  <update id="u" databaseId="mysql">mysql variant</update>',
      '  <update id="u" databaseId="mysql">duplicate variant</update>',
      '  <delete id="d" databaseId="postgres">delete from t</delete>',
      '  <select id="blank" resultType=" " parameterType="">select 1</select>',
      '  <mystery/>',
      '  <resultMap id="ignored" type=""></resultMap>',
      '</mapper>',
    ].join('\n')
    const parsed = parseMapperXml('Mapper.xml', xml)
    expect(parsed.statements.map(s => [s.id, s.tag, s.databaseId])).toEqual([
      ['u', 'update', undefined],
      ['u', 'update', 'mysql'],
      ['d', 'delete', 'postgres'],
      ['blank', 'select', undefined],
    ])
    expect(parsed.statements[3]!.resultType).toBeUndefined()
    expect(parsed.statements[3]!.parameterType).toBeUndefined()
    expect(parsed.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'missing_statement_id' }),
      expect.objectContaining({ kind: 'missing_statement_id' }),
      expect.objectContaining({ kind: 'duplicate_statement_id', detail: 'duplicate statement id u ignored' }),
      expect.objectContaining({ kind: 'duplicate_statement_id', detail: 'duplicate statement id u for databaseId "mysql" ignored' }),
      expect.objectContaining({ kind: 'unknown_xml_tag', detail: 'unrecognized top-level mapper tag <mystery>' }),
    ]))
  })

  it('keeps line numbers with CRLF-free multiline sources and top-level text children', () => {
    const source = ['<mapper namespace="demo.Mapper">', 'text between', '<select id="s">', 'select 1', '</select>', '</mapper>'].join('\n')
    const parsed = parseMapperXml('a.xml', source)
    expect(parsed.lineCount).toBe(6)
    expect(parsed.statements[0]!.line).toBe(3)
    expect(parsed.statements[0]!.sql).toBe('\nselect 1\n')
  })
})
