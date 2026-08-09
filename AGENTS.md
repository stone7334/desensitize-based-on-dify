# AGENTS.md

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