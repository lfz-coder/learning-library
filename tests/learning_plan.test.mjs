import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PLAN_STAGES,
  applyMagneticSnap,
  computePlanProgress,
  nearestStageValue,
  stageLabelForValue,
  stepStageValue,
} from '../src/lib/learningPlan.ts'

test('applyMagneticSnap pulls values within magnetic radius to stage anchors', () => {
  for (const stage of PLAN_STAGES) {
    assert.deepEqual(applyMagneticSnap(stage.value, 6), {
      value: stage.value,
      snappedStage: stage.value,
    })
  }
  assert.deepEqual(applyMagneticSnap(26, 6), { value: 30, snappedStage: 30 })
  assert.deepEqual(applyMagneticSnap(35, 6), { value: 30, snappedStage: 30 })
  assert.deepEqual(applyMagneticSnap(65, 6), { value: 70, snappedStage: 70 })
  assert.deepEqual(applyMagneticSnap(95, 6), { value: 100, snappedStage: 100 })
  assert.deepEqual(applyMagneticSnap(50, 6), { value: 50, snappedStage: null })
  assert.deepEqual(applyMagneticSnap(-10, 6), { value: 0, snappedStage: 0 })
  assert.deepEqual(applyMagneticSnap(120, 6), { value: 100, snappedStage: 100 })
})

test('stepStageValue and stageLabelForValue step across the 4 canonical stages', () => {
  assert.equal(stepStageValue(0, -1), 0)
  assert.equal(stepStageValue(0, 1), 30)
  assert.equal(stepStageValue(30, 1), 70)
  assert.equal(stepStageValue(70, 1), 100)
  assert.equal(stepStageValue(100, 1), 100)
  assert.equal(stepStageValue(100, -1), 70)
  assert.equal(stepStageValue(70, -1), 30)
  assert.equal(stepStageValue(30, -1), 0)

  assert.equal(stageLabelForValue(0), '未读')
  assert.equal(stageLabelForValue(30), '在读')
  assert.equal(stageLabelForValue(70), '精读')
  assert.equal(stageLabelForValue(100), '已掌握')
  assert.equal(nearestStageValue(48), 30)
  assert.equal(nearestStageValue(52), 70)
})

test('computePlanProgress calculates weighted progress accurately', () => {
  const res = computePlanProgress([
    { id: '1', title: 'Core', priority: 'core', done: true },
    { id: '2', title: 'Important', priority: 'important', done: false },
    { id: '3', title: 'Optional', priority: 'optional', done: false },
  ])
  assert.equal(res.progress, 50)
  assert.equal(res.summary.done, 1)
  assert.equal(res.summary.total, 3)
})
