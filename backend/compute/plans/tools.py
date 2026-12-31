"""Register the plan tools shared by desktop chats and task agents."""

from typing import TYPE_CHECKING

from chemistry_agent.agents.tools import Tool, ToolContext
from chemistry_agent.compute.plans.models import (
    NodeRepair,
    PlanDraft,
    PlanExtension,
    PlanFigure,
    PlanProgram,
    PlanQuery,
    ProgramSource,
)
from chemistry_agent.compute.plans.stop import PlanStop

if TYPE_CHECKING:
    from chemistry_agent.compute.plans.service import CalculationPlans


def tools(plans: "CalculationPlans") -> list[Tool]:
    from chemistry_agent.compute.execution.artifacts import ArtifactRead, ArtifactRegister
    from chemistry_agent.compute.execution.results import ResultInspect, ResultRegister
    from chemistry_agent.compute.execution.steps import StepReport
    from chemistry_agent.compute.execution.task_agents import TaskSubmission, submit_task_job
    from chemistry_agent.compute.job_tools import tools as job_tools
    from chemistry_agent.monitoring.schedule_tools import tools as schedule_tools
    from chemistry_agent.monitoring.wait_tools import tools as wait_tools

    async def submit(args: TaskSubmission, context: ToolContext) -> dict:
        return await submit_task_job(plans, args, context)

    return [
        *job_tools(plans),
        *wait_tools(plans),
        *schedule_tools(plans),
        Tool(
            "calculation_task_submit",
            "Task Agent only. Queue one managed Slurm job for this step. "
            "Reuse the same key and inputs for the same submission. After approval and "
            "registration, end the turn while Slurm runs. Explicit new attempts use new keys.",
            TaskSubmission,
            submit,
            True,
        ),
        Tool(
            "calculation_result_register",
            "Advanced sidebar mapping only. Jobs auto-register results; prefer their "
            "results hint. For custom layouts use source inline/manifest/json_paths. "
            "Idempotent key per step/job; no file moves or submission side effects.",
            ResultRegister,
            plans.platform.handler("result.register"),
            True,
        ),
        Tool(
            "calculation_result_inspect",
            "List registered results (omit key), read display data (key), or read a "
            "registered structure (key,file). Read-only; includes source freshness. "
            "Use this to verify the sidebar can read your produced results.",
            ResultInspect,
            plans.platform.handler("result.inspect"),
            True,
        ),
        Tool(
            "calculation_step_report",
            "Report an agent-owned task conclusion with expected_revision, result, reason "
            "and accepted_jobs. One task can own many adopted jobs and failed attempts. "
            "Does not change scheduler outcomes. Finish/cancel active linked jobs first. "
            "For gated NEB work, adopt a job whose scientific gate has passed.",
            StepReport,
            plans.platform.handler("plan.report"),
            True,
        ),
        Tool(
            "calculation_artifact_register",
            "Snapshot a raw job file into immutable platform storage. A stable key makes "
            "registration idempotent. Use returned artifact_id as a file dependency.",
            ArtifactRegister,
            plans.platform.handler("artifact.register"),
            True,
        ),
        Tool(
            "calculation_artifact_read",
            "List, inspect or read immutable file snapshots.",
            ArtifactRead,
            plans.platform.handler("artifact.read"),
            True,
        ),
        Tool(
            "calculation_plan_extend",
            "Append agent-designed steps to this auto-authorized "
            "plan during a job completion turn. Existing nodes and results remain unchanged. "
            "Stable node IDs deduplicate repeated requests. File dependencies may reference "
            "earlier nodes.",
            PlanExtension,
            plans.platform.handler("plan.extend"),
            True,
        ),
        Tool(
            "calculation_plan_stop",
            "Stop this session plan and its submitted jobs on explicit user request. "
            "Repeat to verify remaining jobs. Preserve results.",
            PlanStop,
            plans.platform.handler("plan.stop"),
            True,
        ),
        Tool(
            "calculation_plan_save",
            "Create or revise a general executable calculation DAG. "
            "An explicit /auto QUEUE user header starts it immediately. Otherwise draft. "
            "Nodes: task (agent-owned research goal; execution_host; no fixed script), "
            "job (arbitrary Slurm job.script, host, resources, text files, retrieve, "
            "required_outputs), model (ASE Python writes structure.vasp), "
            "analysis (Python writes result.json; passed=false "
            "blocks descendants). inputs map aliases to structure_id OR upstream node/output. "
            "Code reads alias.vasp and inputs.json (alias: {result} or {structure_id,file}). "
            'analysis.result_files stages any relative file paths (or ["*"] for all). '
            "file_source selects retrieved or remote. inputs.json alias.files maps names "
            "to local paths; no file-type whitelist. "
            "files accepts {node OR job_id OR file_id, path, target, source}; files are staged "
            "at target and described in file_inputs.json. File references imply dependencies. "
            "For job nodes use srun/mpirun in script as needed, never sbatch a detached child. "
            "Job completion wakes the assigned task agent or the original conversation. "
            "Dependencies include all input references. Branches execute concurrently after "
            "authorization (auto mode or panel confirmation). Revisions require plan_id and "
            "expected_revision; confirmed plans are immutable. Use this for new multi-step "
            "research workflows, not just a prose plan. Set group_path on repeated branches, "
            "e.g. [material, adsorbate, initial_site] or [method, scan_value]. Shared inputs "
            "and cross-branch results belong at their common level. Only depends_on and "
            "input references determine execution.",
            PlanDraft,
            plans.platform.handler("plan.save"),
            True,
        ),
        Tool(
            "calculation_plan_program",
            "For a large or repetitive workflow, write a Python program (stdlib, ASE, numpy) "
            "that generates the entire calculation_plan_save JSON document in result.json. "
            "Use loops/functions for site, facet, molecule and frequency branches; the "
            "expanded graph is validated, displayed and executed like any other plan. "
            "Avoid nested code strings: import runpy; "
            "W=runpy.run_path('plan_writer.py')['PlanWriter']; "
            "p=W(title,goal); define standalone normal functions with imports inside. "
            "p.model(id,fn,inputs={},arguments={}); p.analysis(id,fn,inputs=...,"
            "result_files=['OUTCAR']); both accept group_path=[outer_label, inner_label]. "
            "For agent-owned task and Slurm job nodes write the plan JSON directly. "
            "Group repeated candidates by their meaningful dimensions, such as adsorbate then "
            "initial site. Single-source descendants inherit the path for display. "
            "p.ref(id,'structure' or 'result'); p.write(). "
            "Use previous_id to stage a saved generator as previous.py: patch or reuse its "
            "source in Python and execute the corrected program to emit result.json. For an "
            "unterminated multiline literal you can opt in to the helper: import runpy; "
            "from pathlib import Path; h=runpy.run_path('plan_writer.py'); "
            "exec(h['repair_literal_newlines'](Path('previous.py').read_text())).",
            PlanProgram,
            plans.compile_program,
            True,
        ),
        Tool(
            "calculation_plan_source",
            "List saved plan programs or read their source lines, "
            "including failed attempts. Use previous_id in calculation_plan_program to repair "
            "without regenerating the entire workflow.",
            ProgramSource,
            plans.program_source,
            True,
        ),
        Tool(
            "calculation_plan_repair",
            "During automatic fault handling replace one failed node in its existing plan. "
            "Keep its ID, kind and upstream dependencies; supply the complete corrected node "
            "and a reason, or pass node_id to retain settings. Supply the original inputs. "
            "Keep the authorized host, queue and resource limits. "
            "Historical plans are read-only.",
            NodeRepair,
            plans.platform.handler("plan.repair"),
            True,
        ),
        Tool(
            "calculation_plan_plot",
            "Attach one Python figure step to an existing plan. It reads the upstream "
            "result from inputs.json ['data']['result'] when ready, even for running or "
            "completed workflows. Use matplotlib to save a 300 dpi PNG with title and "
            "axis labels/units and write result.json. No new cluster job. The image is "
            "shown inline in the plan and completion message.",
            PlanFigure,
            plans.add_figure,
            True,
        ),
        Tool(
            "calculation_plan_get",
            "Read current plan. For large graphs request node_id for exact code/outputs or "
            "full=true for the complete graph only when necessary. Small plans include "
            "step outputs. Omit plan_id to list this session's plans. Reuse completed outputs "
            "as structure_id in a new plan instead of repeating calculations. Before preparing "
            "or submitting a task, read its latest purpose, text_files and submission_script: "
            "users can edit unstarted steps in the UI. "
            "Honor those saved inputs instead of stale history.",
            PlanQuery,
            plans.platform.handler("plan.get"),
            True,
        ),
    ]
