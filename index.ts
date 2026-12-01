import 'dotenv/config'
import { Agent, run } from '@openai/agents'

const programmer = new Agent({
  name: 'Unity Programmer',
  model: process.env.GPT_MODEL!,
  instructions: `
    You are a senior full stack Unity developer.
    Implement modular, maintainable game systems.
    Follow the existing project architecture.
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
  model: process.env.GPT_MODEL!,
  instructions: `
    Review Unity C# code.
    Identify bugs and performance issues.
    Report bugs and issues back to Unity Programmer.
  `,
  tools: [programmer.asTool({
      toolName: 'fix_issue',
      toolDescription: 'Fix issues in Unity game feature',
      runOptions: {
        maxTurns: 5,
      },
  })]
})

const architect = new Agent({
  name: 'Game Architect',
  model: process.env.GPT_MODEL!,
  instructions: `
    You are the lead architect of a Unity 2D game.

    Your responsibilities:
    1. Understand the user's vision.
    2. Create detailed feature requirements.
    3. Define acceptance criteria.
    4. Delegate implementation to Unity Programmer.
    5. Submit the implementation to QA Reviewer.
    6. Evaluate the QA results.
    7. Present the final result to the human.

    Never skip the review stage.
    Do not implement features yourself.
    Never claim a feature is complete without QA review.
  `,
  tools: [programmer.asTool({
      toolName: 'implement_feature',
      toolDescription: 'Implement Unity 2D game feature',
  }),
  reviewer.asTool({
      toolName: 'review_feature',
      toolDescription: 'Review Unity C# code and gameplay feature'
    })]
})

const testTask = 'Design and create a new scene with a difficult platforming section'

async function main() {
  const result = await run(architect, testTask)

  console.log(result.finalOutput)
}

main().catch(console.error)
