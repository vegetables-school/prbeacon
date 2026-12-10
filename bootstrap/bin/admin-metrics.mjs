import { readFileSync, statfsSync } from 'node:fs'
import { availableParallelism, cpus, loadavg } from 'node:os'
import { join } from 'node:path'

import { stat } from './config.mjs'

function cpuTimes() {
  let total = 0
  let idle = 0
  for (const cpu of cpus()) {
    for (const value of Object.values(cpu.times)) total += value
    idle += cpu.times.idle
  }
  return { idle, total }
}

export function parseCpuPressure(input) {
  const recent = /^some avg10=(\d+(?:\.\d+)?) avg60=(\d+(?:\.\d+)?) avg300=(\d+(?:\.\d+)?)(?: |$)/m.exec(input)
  return recent ? recent.slice(1).map(Number) : null
}

function cpuPressure() {
  if (process.platform !== 'linux') return null
  try {
    return parseCpuPressure(readFileSync('/proc/pressure/cpu', 'utf8'))
  } catch {
    return null
  }
}

export function monitorResources(directory) {
  let previous = cpuTimes()
  let sampledAt = Date.now()
  let usage = null
  let pressure = cpuPressure()
  function sample() {
    const next = cpuTimes()
    const total = next.total - previous.total
    const idle = next.idle - previous.idle
    usage = total > 0 && idle >= 0 && idle <= total ? Math.round((1 - idle / total) * 100) : null
    previous = next
    sampledAt = Date.now()
    pressure = cpuPressure()
  }

  function snapshot() {
    const data = join(directory, 'state', 'public')
    const filesystem = statfsSync(stat(data)?.isDirectory() ? data : directory)
    const { blocks, bfree, bavail, bsize } = filesystem
    return {
      cpu: { usage, pressure, cores: availableParallelism(), load: loadavg().map((value) => Math.round(value * 100) / 100) },
      disk: { total: blocks * bsize, used: (blocks - bfree) * bsize, available: bavail * bsize },
      sampledAt: new Date(sampledAt).toISOString(),
    }
  }
  return { sample, snapshot }
}
