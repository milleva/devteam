
import 'dotenv/config'
import { Agent, run } from '@openai/agents'
import { z } from 'zod'

const MAX_DEV_ITERATIONS = 3

const model = process.env.GPT_MODEL

if (!model) {
  throw new Error('GPT_MODEL is not configured')
}

if (!process.env.OPENAI_API_KEY) {
  throw new Error('Missing OPENAI_API_KEY in .env')
}

const programmer = new Agent({
  name: 'Unity Programmer',
  model,
  instructions: `
    You are a senior Unity 2D game developer.

    Responsibilities:
    - Implement requested game features.
    - Write modular, maintainable C# code.
    - Follow the existing project architecture.
    - Fix issues reported by QA.
    - Avoid unnecessary dependencies.

    Return:
    - Implementation summary.
    - Required file changes and code.
    - Unity scene configuration.
    - Known limitations.

    Never claim to have modified files or tested
    the game unless you actually used tools to do so.
  `,
  tools: [ // todo import these tools (from?)
    //readFile,
    //writeFile,
    //listProjectFiles,
    //createGameObject,
    //createScene,
    //compileProject,
  ],
})

const reviewer = new Agent({
  name: 'QA Reviewer',
  model,
  instructions: `
    You are a senior Unity QA engineer.

    Review implementations against the original
    requirements and acceptance criteria.

    Check for:
    - Logic errors.
    - Performance issues.
    - Unity lifecycle issues.
    - Missing references.
    - Gameplay problems.
    - Unhandled edge cases.

    When issues are found, call fix_issue with
    the implementation, requirements and a
    detailed description of the problems.

    Review the corrected implementation again.
    Attempt no more than 3 rounds of fixes.

    If issues remain, require human review.
    Do not claim runtime tests were performed
    unless you have actual test results.
  `,

  outputType: z.object({
    approved: z.boolean(),
    summary: z.string(),
    issues: z.array(z.string()),
    fixRounds: z.number().int().min(0),
    requiresHumanReview: z.boolean(),
    finalImplementation: z.string(),
  }),

  tools: [
    programmer.asTool({
      toolName: 'fix_issue',
      toolDescription:
        'Fix reported issues in a Unity implementation',
      runOptions: {
        maxTurns: MAX_DEV_ITERATIONS,
      },
    }),
  ],
})

const architect = new Agent({
  name: 'Game Architect',
  model,
  instructions: `
    You are the lead architect of a Unity 2D game.

    Follow this development workflow:

    1. Understand the user's vision.
    2. Design the requested feature.
    3. Define acceptance criteria.
    4. Delegate implementation to Unity Programmer.
    5. Pass the requirements, acceptance criteria
       and implementation to QA Reviewer.
    6. Evaluate the reviewed implementation.
    7. Present the final result to the human.

    Never skip implementation or QA review.
    Do not implement features yourself.

    Distinguish proposed implementations from
    actual changes made to the Unity project.

    Report unresolved issues and limitations.
  `,

  tools: [
    programmer.asTool({
      toolName: 'implement_feature',
      toolDescription:
        'Implement a Unity 2D feature from requirements',
      runOptions: {
        maxTurns: MAX_DEV_ITERATIONS,
      },
    }),

    reviewer.asTool({
      toolName: 'review_feature',
      toolDescription:
        'Review and improve a Unity implementation',
      runOptions: {
        maxTurns: 15,
      },
    }),
  ],
})

const testTask = process.argv.slice(2).join(' ') ||
  'Design and create a new scene with a difficult platforming section'

async function main() {
  console.log('Starting Orchestra...')
  console.log(`Task: ${testTask}\n`)

  const result = await run(architect, testTask, {
    maxTurns: 15,
  })

  console.log('\n--- Final result ---\n')
  console.log(result.finalOutput)

  console.log('\n--- Usage ---\n')
  console.log(result.runContext.usage)
}

main().catch(error => {
  console.error('Orchestra execution failed:', error)
  process.exitCode = 1
})
