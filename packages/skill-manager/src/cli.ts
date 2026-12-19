#!/usr/bin/env node
import { compare, snapshot } from './bundle.js'
import { prepare } from './deployment.js'
import { manage } from './management.js'
import { audit, evaluateInstructions, planDigest, replay } from './replay.js'
import { readSync } from 'node:fs'

function readInput(kind: 'bundle' | 'replay') {
  const buffer = Buffer.alloc((kind === 'bundle' ? 12 : 2) * 1024 * 1024 + 1)
  let length = 0
  while (length < buffer.length) {
    const size = readSync(0,buffer,length,buffer.length-length,null)
    if (!size) break
    length += size
  }
  if (length === buffer.length) throw Error('skill-' + kind + ':too-large')
  return JSON.parse(buffer.toString('utf8',0,length))
}

function run(command: string, args: string[]) {
  if (command === 'plan' && args.length === 0) return {plan:planDigest(readInput('replay'))}
  if (command === 'audit' && args.length === 2) return audit(readInput('replay'),args[0],args[1])
  if (command === 'replay' && args.length === 0) return replay(readInput('replay'))
  if (command === 'manage' && args.length === 0) return manage(readInput('bundle'))
  if (command === 'import' && args.length === 1) return manage(readInput('bundle'),args[0])
  if (command === 'prepare' && args.length === 4) return prepare(args[0],args[1],args[2],args[3])
  if (command === 'preview' && args.length === 1) return snapshot(args[0]).manifest
  if (command === 'compare' && args.length === 2) {
    const before = snapshot(args[0]).manifest
    const after = snapshot(args[1]).manifest
    return { before:before.sha256, after:after.sha256, changes:compare(before,after) }
  }
  throw Error('skill-bundle:usage')
}

// One line from the trusted supervisor per job. Bound the input before JSON parsing.
async function evaluatePipe([planHash, verifier, current, candidate]: string[]) {
  const controller = new AbortController()
  const stop = () => {
    controller.abort(new Error('skill-replay:cancelled'))
    process.stdin.destroy()
    process.stdout.destroy()
  }
  process.once('SIGINT', stop)
  process.stdout.on('error', stop)
  const input = process.stdin[Symbol.asyncIterator]()
  async function send(frame: object) {
    controller.signal.throwIfAborted()
    const timeout = setTimeout(stop, 120_000)
    try {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => reject(controller.signal.reason)
        controller.signal.addEventListener('abort', cancel, {once:true})
        process.stdout.write(JSON.stringify(frame) + '\n', error => {
          controller.signal.removeEventListener('abort', cancel)
          if (error) reject(new Error('skill-replay:disconnected'))
          else resolve()
        })
      })
    } finally {
      clearTimeout(timeout)
    }
  }
  async function receive(limit: number) {
    const timeout = setTimeout(stop, 120_000)
    try {
      const chunks: Buffer[] = []
      let length = 0
      for (;;) {
        const {done, value} = await input.next()
        if (done || !Buffer.isBuffer(value)) throw Error('skill-replay:disconnected')
        length += value.length
        if (length > limit) throw Error('skill-replay:too-large')
        chunks.push(value)
        const end = value.indexOf(10)
        if (end < 0) continue
        if (end !== value.length - 1) throw Error('skill-replay:unexpected-input')
        return JSON.parse(new TextDecoder('utf8', {fatal:true}).decode(Buffer.concat(chunks)))
      }
    } finally {
      clearTimeout(timeout)
    }
  }
  try {
    const plan = await receive(2 * 1024 * 1024)
    const report = await evaluateInstructions(plan, planHash, verifier, {current, candidate},
      async (job, instruction, signal) => {
        signal.throwIfAborted()
        await send({type:'job', job, instruction})
        return receive(32 * 1024)
      }, controller.signal)
    await send({type:'report', report})
  } finally {
    process.off('SIGINT', stop)
    process.stdin.destroy()
  }
}

try {
  if (process.argv[2] === 'evaluate' && process.argv.length === 7) {
    await evaluatePipe(process.argv.slice(3))
  } else {
    console.log(JSON.stringify(run(process.argv[2], process.argv.slice(3)), null, 2))
  }
} catch (error) {
  const message = error instanceof Error ? error.message : ''
  console.error(/^skill-(?:bundle|replay):[a-z-]+$/.test(message) ? message : 'skill-bundle:read-failed')
  process.exitCode = 1
}
