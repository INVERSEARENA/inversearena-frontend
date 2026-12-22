import type { PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "./db/prisma";
import { FollowService } from "./services/followService";
import { JackpotService } from "./services/jackpotService";
import { ClanService } from "./services/clanService";
import { PlayerLimitsService } from "./services/playerLimitsService";
import { FeeSponsorshipService } from "./services/feeSponsorshipService";
import { ArenaMessageService } from "./services/arenaMessageService";

export interface ContainerConfig {
  prisma?: PrismaClient;
}

export interface AppContainer {
  prisma: PrismaClient;
  followService: FollowService;
  jackpotService: JackpotService;
  clanService: ClanService;
  playerLimitsService: PlayerLimitsService;
  feeSponsorshipService: FeeSponsorshipService;
  arenaMessageService: ArenaMessageService;
}

let cached: AppContainer | null = null;

export function createContainer(config: ContainerConfig = {}): AppContainer {
  const prisma = config.prisma ?? defaultPrisma;
  return {
    prisma,
    followService: new FollowService(),
    jackpotService: new JackpotService(),
    clanService: new ClanService(),
    playerLimitsService: new PlayerLimitsService(prisma),
    feeSponsorshipService: new FeeSponsorshipService(),
    arenaMessageService: new ArenaMessageService(),
  };
}

export function getContainer(): AppContainer {
  if (!cached) cached = createContainer();
  return cached;
}
