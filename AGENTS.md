# AGENTS.md

## 【最高强制规范｜任何编码任务最先执行，不可忽略】
在每一轮对话开始思考前，主动重读本段硬性编码流程


已修改但未在git提交的代码做以下检查硬性编码流程（严格按顺序执行，**禁止跳过任意步骤**），如有违反，需要先征得同意。
1. 新增组件、新增功能、编写任何代码前，**主动检索项目内同类UI、同类业务模块**；
2. 对比现有代码：组件结构、hooks使用、样式方案、接口调用、命名规范；
3. 严格对齐已有实现范式；**严禁自创全新代码模式、全新组件写法**；
4. 如果找不到可供参考的现有代码，先向我确认方案，禁止直接生成不兼容代码。
5. 本次新增和修改的代码，未在git提交的代码不能影响系统原有的功能，只能对本次修改功能生效。
6.违规判定：生成代码风格、架构与项目现存实现不一致，视为无效输出，必须重新实现。
7.不要去改项目本身已有的核心代码和方法等。




## Project Overview

Dify is an open-source platform for developing LLM applications with an intuitive interface combining agentic AI workflows, RAG pipelines, agent capabilities, and model management.

The codebase is split into:

- **Backend API** (`/api`): Python Flask application organized with Domain-Driven Design
- **Frontend Web** (`/web`): Next.js application using TypeScript and React
- **Docker deployment** (`/docker`): Containerized deployment configurations
- **Dify Agent Backend** (`/dify-agent`): Backend services for managing and executing agent

## Backend Workflow

- Read `api/AGENTS.md` for details
- Run backend CLI commands through `uv run --project api <command>`.
- Integration tests are CI-only and are not expected to run in the local environment.

## Frontend Workflow

- Read `web/AGENTS.md` for details

## Testing & Quality Practices

- Follow TDD: red → green → refactor.
- Use `pytest` for backend tests with Arrange-Act-Assert structure.
- Enforce strong typing; avoid `Any` and prefer explicit type annotations.
- Write self-documenting code; only add comments that explain intent.

## Language Style

- **Python**: Keep type hints on functions and attributes, and implement relevant special methods (e.g., `__repr__`, `__str__`). Prefer `TypedDict` over `dict` or `Mapping` for type safety and better code documentation.
- **TypeScript**: Use the strict config, rely on ESLint (`pnpm lint:fix` preferred) plus `pnpm type-check`, and avoid `any` types.

## General Practices

- Prefer editing existing files; add new documentation only when requested.
- Inject dependencies through constructors and preserve clean architecture boundaries.
- Handle errors with domain-specific exceptions at the correct layer.

## Project Conventions

- Backend architecture adheres to DDD and Clean Architecture principles.
- Async work runs through Celery with Redis as the broker.
- Frontend user-facing strings must use `web/i18n/en-US/`; avoid hardcoded text.



## 代码修改、环境修改、任意修改本地信息的操作

- 先提供解决方案给人员，每一次修改都等待人员确认回复“好的” “可以” “同意” ，再开始修改本地代码或者其他信息文件，否则不要自行、主动，在未经过人员确认的前提下做修改动作。 每次对话后的修改都要确认再修改，一个任务里的多次对话要单独确认，例如一个任务里有2个对话，不能只要求用户确定第一个对话，后续的就放弃，必须全部确认再修改。

- 修改代码或者写新代码要遵循本项目的基本规范、语法规范等等。

- 修改代码或者写新代码要仔细确认是否会影响系统的已有功能，如有不确定的地方，提前问题等待确认。

- 增加新代码前，注意系统已有的一些功能的写法和ui的写法，尽量使用现有的写法去模仿，不要自作主张使用新的写法，如要使用新的写法，请先询问确认。




<!--
1. 仅对本次Git变更文件执行eslint + type-check
2. 只关注【本次修改代码所在行】产生的错误；历史遗留警告仅记录，不自动修复
3. 如果校验通过，直接结束，禁止重复执行检查
4. 校验失败最多尝试修复1轮，不无限循环重试
查看项目的 lint/type-check 配置，读取项目eslint配置、tsconfig，获取本次修改和新增的文件，执行检查、修复。

5.本次的这些代码改动会不会影响到系统的原有一些功能。
-->