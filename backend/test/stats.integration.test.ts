import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { sign } from 'hono/jwt'
import type { StatsResult } from '@time-manage/shared'
import { createTaskFixtures } from './fixtures.js'

const fixtures = await createTaskFixtures()
process.env.DATABASE_URL = fixtures.url
process.env.NODE_ENV = 'production'
process.env.JWT_SECRET = 'local-stats-integration-test'
const { app } = await import('../src/index.js')
const { pool } = await import('../src/db/index.js')
const token = await sign({ sub: 'qa-user', exp: Math.floor(Date.now() / 1000) + 3600 }, process.env.JWT_SECRET)
after(async () => { await pool.end(); await fixtures.cleanup() })

await fixtures.client.query(`INSERT INTO tasks (id,user_id,title,start_time,end_time,status) VALUES
  ('week-unset','qa-user','未填写维度','2026-11-16T08:00:00Z','2026-11-16T10:00:00Z','done'),
  ('week-project','qa-user','部分填写维度','2026-11-17T08:00:00Z','2026-11-17T08:30:00Z','todo'),
  ('month-tag','qa-user','月内较早的任务','2026-11-02T08:00:00Z','2026-11-02T09:00:00Z','done')`)
await fixtures.client.query(`INSERT INTO task_dimension_values (id,task_id,dimension_id,option_id) VALUES
  ('stats-week-project','week-project','project','project-a'),
  ('stats-month-project','month-tag','project','project-a'),
  ('stats-month-tag','month-tag','tag','research')`)

async function stats(start: string, end: string): Promise<StatsResult> {
  const res = await app.request(`/api/stats?start=${start}&end=${end}`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(res.status, 200)
  return (await res.json() as { data: StatsResult }).data
}

test('周内维度全部未填写时仍返回维度图表和明细数据', async () => {
  const week = await stats('2026-11-16', '2026-11-22')
  assert.equal(week.totalCount, 2)
  assert.equal(week.totalMinutes, 150)
  assert.equal(week.completedCount, 1)
  assert.deepEqual(week.dimensionStats.tag, [{
    dimensionId: 'tag', optionId: '__unset__', optionName: '未设置', color: '#94a3b8',
    totalMinutes: 150, taskCount: 2, percentage: 100,
  }])
  assert.deepEqual(week.dailyDimensionMinutes.tag.map(row => row.minutes), [120, 30, 0, 0, 0, 0, 0])
  assert(!('context' in week.dimensionStats))
  assert(!('foreign' in week.dimensionStats))
})

test('部分未填写时，维度总时长、任务数与汇总一致', async () => {
  const week = await stats('2026-11-16', '2026-11-22')
  assert.deepEqual(week.dimensionStats.project.map(row => [row.optionId, row.totalMinutes, row.taskCount, row.percentage]), [
    ['__unset__', 120, 1, 80], ['project-a', 30, 1, 20],
  ])
  assert.equal(week.dailyDimensionMinutes.project.reduce((sum, row) => sum + row.minutes, 0), week.totalMinutes)
})

test('月统计保留子节点明细和根节点每日汇总，并计入未填写任务', async () => {
  const month = await stats('2026-11-01', '2026-11-30')
  assert.equal(month.totalCount, 3)
  assert.equal(month.totalMinutes, 210)
  assert.deepEqual(month.dimensionStats.tag.map(row => [row.optionId, row.totalMinutes]), [['__unset__', 150], ['research', 60]])
  assert.equal(month.dailyDimensionMinutes.tag.find(row => row.date === '2026-11-02' && row.optionName === '工作')?.minutes, 60)
  for (const rows of Object.values(month.dimensionStats)) {
    assert.equal(rows.reduce((sum, row) => sum + row.totalMinutes, 0), month.totalMinutes)
    assert.equal(rows.reduce((sum, row) => sum + row.taskCount, 0), month.totalCount)
  }
})

test('没有任务的时间段保持空统计', async () => {
  const empty = await stats('2026-12-01', '2026-12-07')
  assert.equal(empty.totalCount, 0)
  assert.deepEqual(empty.dimensionStats, {})
  assert.deepEqual(empty.dailyDimensionMinutes, {})
  assert.equal(empty.dailyMinutes.length, 7)
})
