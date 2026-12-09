import {Context, DateTime, Effect, Layer, Schema} from "effect";

import type {ApplicationClock} from "./application-clock.js";
import {
  type AuthorizationOperations,
  AuthorizationService,
} from "./authorization.js";
import {
  type ArtifactRepositoryFailure,
  type AuthorizationDenied,
  InvalidProjectName,
  ProjectArchived,
  type ProjectConflict,
  ProjectNotFound,
  ProjectSelectionRequired,
} from "../core/errors.js";
import {hasCapability, isHumanAdministrator, principalCapabilities} from "../core/identity.js";
import type {Principal} from "../core/identity.js";
import {
  projectMemberRoles,
  projectVisibilitySettings,
  type ProjectMemberRecord,
  type ProjectMemberRole,
  type ProjectRecord,
  type ProjectVisibility,
} from "../core/model.js";
import type {
  CreateProject,
  IdGenerator,
  RenameProject,
  SetProjectArchive,
  SetProjectVisibility,
  WriteProjectMember,
} from "../core/ports.js";

const projectNameSchema = Schema.Trim.check(Schema.isLengthBetween(1, 120));
const decodeProjectName = Schema.decodeUnknownEffect(projectNameSchema);

/** Input for creating one project inside the current installation. */
export interface CreateProjectCommand {
  readonly name: string;
  readonly principal: Principal;
}

/** Input for changing one project's visibility. */
export interface SetProjectVisibilityCommand extends ReadProjectCommand {
  readonly visibility: ProjectVisibility;
}

/** Input for adding one member to a private project. */
export interface AddProjectMemberCommand extends ReadProjectCommand {
  readonly memberId: string;
  readonly role: ProjectMemberRole;
}

/** Input for removing one member from a project. */
export interface RemoveProjectMemberCommand extends ReadProjectCommand {
  readonly memberId: string;
}

/** Input for selecting one active project, with omission allowed for zero-setup use. */
export interface ResolveActiveProjectCommand {
  readonly principal: Principal;
  readonly projectId: string | null;
}

/** Input for reading one project inside the current installation. */
export interface ReadProjectCommand {
  readonly principal: Principal;
  readonly projectId: string;
}

/** Input for changing one project's label. */
export interface RenameProjectCommand extends ReadProjectCommand {
  readonly name: string;
}

/** Persistence required by project lifecycle operations. */
export interface ProjectManagementRepository {
  readonly createProject: (
    command: CreateProject,
  ) => Effect.Effect<ProjectRecord, ProjectConflict | ArtifactRepositoryFailure>;
  readonly findProject: (
    projectId: string,
  ) => Effect.Effect<ProjectRecord | null, ArtifactRepositoryFailure>;
  readonly listProjects: () => Effect.Effect<
    readonly ProjectRecord[],
    ArtifactRepositoryFailure
  >;
  readonly addProjectMember: (
    command: WriteProjectMember,
  ) => Effect.Effect<ProjectMemberRecord, ArtifactRepositoryFailure>;
  readonly findProjectMember: (
    projectId: string,
    memberId: string,
  ) => Effect.Effect<ProjectMemberRecord | null, ArtifactRepositoryFailure>;
  readonly listProjectMembers: (
    projectId: string,
  ) => Effect.Effect<readonly ProjectMemberRecord[], ArtifactRepositoryFailure>;
  readonly removeProjectMember: (
    projectId: string,
    memberId: string,
  ) => Effect.Effect<void, ArtifactRepositoryFailure>;
  readonly setProjectVisibility: (
    command: SetProjectVisibility,
  ) => Effect.Effect<ProjectRecord, ArtifactRepositoryFailure>;
  readonly renameProject: (
    command: RenameProject,
  ) => Effect.Effect<ProjectRecord, ProjectNotFound | ArtifactRepositoryFailure>;
  readonly setProjectArchive: (
    command: SetProjectArchive,
  ) => Effect.Effect<
    ProjectRecord,
    ProjectConflict | ProjectNotFound | ArtifactRepositoryFailure
  >;
}

/** Dependencies used to construct project lifecycle operations. */
export interface ProjectManagementDependencies {
  readonly clock: ApplicationClock;
  readonly ids: IdGenerator;
  readonly installationId: string;
  readonly repository: ProjectManagementRepository;
}

/** Expected failures produced by project lifecycle operations. */
export type ProjectManagementFailure =
  | ArtifactRepositoryFailure
  | AuthorizationDenied
  | InvalidProjectName
  | ProjectArchived
  | ProjectConflict
  | ProjectNotFound
  | ProjectSelectionRequired;

interface ProjectManagementOperations {
  readonly archiveProject: (
    command: ReadProjectCommand,
  ) => Effect.Effect<ProjectRecord, ProjectManagementFailure>;
  readonly createProject: (
    command: CreateProjectCommand,
  ) => Effect.Effect<ProjectRecord, ProjectManagementFailure>;
  readonly getProject: (
    command: ReadProjectCommand,
  ) => Effect.Effect<ProjectRecord, ProjectManagementFailure>;
  readonly listProjects: (
    principal: Principal,
  ) => Effect.Effect<readonly ProjectRecord[], ProjectManagementFailure>;
  readonly addProjectMember: (
    command: AddProjectMemberCommand,
  ) => Effect.Effect<ProjectMemberRecord, ProjectManagementFailure>;
  readonly listProjectMembers: (
    command: ReadProjectCommand,
  ) => Effect.Effect<readonly ProjectMemberRecord[], ProjectManagementFailure>;
  readonly removeProjectMember: (
    command: RemoveProjectMemberCommand,
  ) => Effect.Effect<void, ProjectManagementFailure>;
  readonly renameProject: (
    command: RenameProjectCommand,
  ) => Effect.Effect<ProjectRecord, ProjectManagementFailure>;
  readonly setProjectVisibility: (
    command: SetProjectVisibilityCommand,
  ) => Effect.Effect<ProjectRecord, ProjectManagementFailure>;
  readonly resolveActiveProject: (
    command: ResolveActiveProjectCommand,
  ) => Effect.Effect<ProjectRecord, ProjectManagementFailure>;
  readonly unarchiveProject: (
    command: ReadProjectCommand,
  ) => Effect.Effect<ProjectRecord, ProjectManagementFailure>;
}

/** Owns project selection and lifecycle policy for one installation. */
export class ProjectManagementService extends Context.Service<
  ProjectManagementService,
  ProjectManagementOperations
>()("artifact-server/application/ProjectManagementService") {
  /** Construct project operations from deployment-neutral persistence. */
  static readonly layer = (
    dependencies: ProjectManagementDependencies,
  ): Layer.Layer<ProjectManagementService, never, AuthorizationService> =>
    Layer.effect(
      ProjectManagementService,
      Effect.gen(function*() {
        const authorization = yield* AuthorizationService;
        return makeProjectManagementService(dependencies, authorization);
      }),
    );
}

function makeProjectManagementService(
  dependencies: ProjectManagementDependencies,
  authorization: AuthorizationOperations,
): ProjectManagementOperations {
  const administersProjects = (principal: Principal): boolean =>
    isHumanAdministrator(principal) ||
    hasCapability(principal, principalCapabilities.manageProjects);

  const requireMembership = Effect.fn(
    "ProjectManagementService.requireMembership",
  )(function*(principal: Principal, project: ProjectRecord) {
    if (project.visibility === projectVisibilitySettings.open) return;
    if (administersProjects(principal)) return;
    const member = yield* dependencies.repository.findProjectMember(
      project.id,
      principal.id,
    );
    if (member === null) {
      return yield* new ProjectNotFound({message: "The project does not exist."});
    }
  });

  const requireProject = Effect.fn("ProjectManagementService.requireProject")(
    function*(principal: Principal, projectId: string) {
      yield* authorization.requireProjectAccess(principal);
      const project = yield* dependencies.repository.findProject(projectId);
      if (
        project !== null &&
        project.installationId === dependencies.installationId
      ) {
        yield* requireMembership(principal, project);
        yield* Effect.annotateCurrentSpan({"artifact.project.id": project.id});
        return project;
      }
      return yield* new ProjectNotFound({message: "The project does not exist."});
    },
  );

  const listProjects = Effect.fn("ProjectManagementService.listProjects")(
    function*(principal: Principal) {
      yield* authorization.requireProjectAccess(principal);
      const projects = yield* dependencies.repository.listProjects();
      if (administersProjects(principal)) return projects;
      const visible: ProjectRecord[] = [];
      for (const project of projects) {
        if (project.visibility === projectVisibilitySettings.open) {
          visible.push(project);
          continue;
        }
        const member = yield* dependencies.repository.findProjectMember(
          project.id,
          principal.id,
        );
        if (member !== null) visible.push(project);
      }
      return visible;
    },
  );

  const resolveActiveProject = Effect.fn(
    "ProjectManagementService.resolveActiveProject",
  )(function*(command: ResolveActiveProjectCommand) {
    if (command.projectId !== null) {
      const project = yield* requireProject(command.principal, command.projectId);
      if (project.archivedAt !== null) {
        return yield* new ProjectArchived({
          message: "The project is archived and cannot accept new work.",
        });
      }
      return project;
    }
    const projects = (yield* listProjects(command.principal)).filter(
      (project) => project.archivedAt === null,
    );
    const onlyProject = projects.length === 1 ? projects[0] : undefined;
    if (onlyProject !== undefined) {
      yield* Effect.annotateCurrentSpan({"artifact.project.id": onlyProject.id});
      return onlyProject;
    }
    if (projects.length === 0) {
      return yield* new ProjectNotFound({
        message: "This installation has no active project.",
      });
    }
    return yield* new ProjectSelectionRequired({
      message: `Choose a project before continuing: ${projects.map(
        ({id, name}) => `${name} (${id})`,
      ).join(", ")}.`,
      projects: projects.map(({id, name}) => ({id, name})),
    });
  });

  const createProject = Effect.fn("ProjectManagementService.createProject")(
    function*(command: CreateProjectCommand) {
      yield* authorization.requireProjectManagement(command.principal);
      const name = yield* parseProjectName(command.name);
      const project = yield* dependencies.repository.createProject({
        archivedAt: null,
        createdAt: DateTime.formatIso(yield* dependencies.clock.now),
        id: dependencies.ids.projectId(),
        installationId: dependencies.installationId,
        name,
        visibility: projectVisibilitySettings.open,
      });
      yield* Effect.annotateCurrentSpan({"artifact.project.id": project.id});
      return project;
    },
  );

  const getProject = Effect.fn("ProjectManagementService.getProject")(
    function*(command: ReadProjectCommand) {
      return yield* requireProject(command.principal, command.projectId);
    },
  );

  const renameProject = Effect.fn("ProjectManagementService.renameProject")(
    function*(command: RenameProjectCommand) {
      yield* authorization.requireProjectManagement(command.principal);
      yield* requireProject(command.principal, command.projectId);
      return yield* dependencies.repository.renameProject({
        name: yield* parseProjectName(command.name),
        projectId: command.projectId,
      });
    },
  );

  const setProjectArchive = Effect.fn(
    "ProjectManagementService.setProjectArchive",
  )(function*(command: ReadProjectCommand, archivedAt: string | null) {
    yield* authorization.requireProjectManagement(command.principal);
    const project = yield* requireProject(command.principal, command.projectId);
    const alreadyInRequestedState = archivedAt === null
      ? project.archivedAt === null
      : project.archivedAt !== null;
    if (alreadyInRequestedState) return project;
    return yield* dependencies.repository.setProjectArchive({
      archivedAt,
      projectId: command.projectId,
    });
  });

  const archiveProject = Effect.fn("ProjectManagementService.archiveProject")(
    function*(command: ReadProjectCommand) {
      return yield* setProjectArchive(
        command,
        DateTime.formatIso(yield* dependencies.clock.now),
      );
    },
  );

  const unarchiveProject = Effect.fn(
    "ProjectManagementService.unarchiveProject",
  )(function*(command: ReadProjectCommand) {
    return yield* setProjectArchive(command, null);
  });

  const requireMemberManagement = Effect.fn(
    "ProjectManagementService.requireMemberManagement",
  )(function*(principal: Principal, project: ProjectRecord) {
    if (administersProjects(principal)) return;
    const member = yield* dependencies.repository.findProjectMember(
      project.id,
      principal.id,
    );
    if (member?.role === projectMemberRoles.manager) return;
    return yield* new ProjectNotFound({message: "The project does not exist."});
  });

  const setProjectVisibility = Effect.fn(
    "ProjectManagementService.setProjectVisibility",
  )(function*(command: SetProjectVisibilityCommand) {
    yield* authorization.requireProjectManagement(command.principal);
    const project = yield* requireProject(command.principal, command.projectId);
    if (project.visibility === command.visibility) return project;
    return yield* dependencies.repository.setProjectVisibility({
      projectId: project.id,
      visibility: command.visibility,
    });
  });

  const listProjectMembers = Effect.fn(
    "ProjectManagementService.listProjectMembers",
  )(function*(command: ReadProjectCommand) {
    const project = yield* requireProject(command.principal, command.projectId);
    yield* requireMemberManagement(command.principal, project);
    return yield* dependencies.repository.listProjectMembers(project.id);
  });

  const addProjectMember = Effect.fn(
    "ProjectManagementService.addProjectMember",
  )(function*(command: AddProjectMemberCommand) {
    const project = yield* requireProject(command.principal, command.projectId);
    yield* requireMemberManagement(command.principal, project);
    return yield* dependencies.repository.addProjectMember({
      createdAt: DateTime.formatIso(yield* dependencies.clock.now),
      memberId: command.memberId,
      projectId: project.id,
      role: command.role,
    });
  });

  const removeProjectMember = Effect.fn(
    "ProjectManagementService.removeProjectMember",
  )(function*(command: RemoveProjectMemberCommand) {
    const project = yield* requireProject(command.principal, command.projectId);
    yield* requireMemberManagement(command.principal, project);
    yield* dependencies.repository.removeProjectMember(
      project.id,
      command.memberId,
    );
  });

  return ProjectManagementService.of({
    addProjectMember,
    archiveProject,
    createProject,
    getProject,
    listProjectMembers,
    listProjects,
    removeProjectMember,
    renameProject,
    resolveActiveProject,
    setProjectVisibility,
    unarchiveProject,
  });
}

function parseProjectName(
  input: string,
): Effect.Effect<string, InvalidProjectName> {
  return decodeProjectName(input).pipe(
    Effect.mapError(() =>
      new InvalidProjectName({
        message: "Project names must contain between 1 and 120 characters.",
      })
    ),
  );
}
