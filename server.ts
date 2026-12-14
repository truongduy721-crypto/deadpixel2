import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  ClientMessage,
  ServerMessage,
  LobbyPlayer,
  PlayerState,
  ZombieEntity,
  PickupEntity,
  WeaponType,
  ZombieType,
  GameEndStats
} from './src/game/types.ts';
import { WEAPONS, ZOMBIE_TEMPLATES, WAVE_CONFIGS, MAP_WIDTH, MAP_HEIGHT } from './src/game/constants.ts';
import { generateCityObstacles, moveWithCollision, checkCollision, findSafeSpawnPosition } from './src/game/map.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;
const server = http.createServer(app);

app.use(express.json());

// In-memory persistent Leaderboard
interface ServerLeaderboardEntry {
  id: string;
  playerName: string;
  skin: 'cyan' | 'red' | 'blond' | 'soldier';
  score: number;
  waveReached: number;
  zombiesKilled: number;
  totalDamage: number;
  survivalTimeSeconds: number;
  date: string;
  mode: 'solo' | 'co-op';
}

const serverLeaderboard: ServerLeaderboardEntry[] = [
  {
    id: 'score_1',
    playerName: 'Sarge_Miller',
    skin: 'soldier',
    score: 48500,
    waveReached: 10,
    zombiesKilled: 248,
    totalDamage: 14200,
    survivalTimeSeconds: 780,
    date: '2026-10-25',
    mode: 'solo'
  },
  {
    id: 'score_2',
    playerName: 'Ghost_Cyan',
    skin: 'cyan',
    score: 36200,
    waveReached: 9,
    zombiesKilled: 195,
    totalDamage: 11500,
    survivalTimeSeconds: 645,
    date: '2026-10-24',
    mode: 'co-op'
  },
  {
    id: 'score_3',
    playerName: 'Valkyrie',
    skin: 'blond',
    score: 28900,
    waveReached: 8,
    zombiesKilled: 162,
    totalDamage: 9400,
    survivalTimeSeconds: 520,
    date: '2026-10-22',
    mode: 'solo'
  }
];

// REST API
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', serverTime: Date.now() });
});

app.get('/api/rooms', (req, res) => {
  const roomList = Array.from(rooms.values()).map(r => ({
    id: r.id,
    playerCount: r.players.size,
    status: r.status,
    wave: r.currentWave + 1
  }));
  res.json({ rooms: roomList });
});

app.get('/api/leaderboard', (req, res) => {
  res.json({ leaderboard: serverLeaderboard });
});

app.post('/api/leaderboard', (req, res) => {
  const entry: ServerLeaderboardEntry = req.body;
  if (entry && entry.playerName && typeof entry.score === 'number') {
    serverLeaderboard.push(entry);
    serverLeaderboard.sort((a, b) => b.score - a.score);
    if (serverLeaderboard.length > 30) {
      serverLeaderboard.length = 30; // keep top 30
    }
    res.json({ success: true, entry });
  } else {
    res.status(400).json({ error: 'Invalid leaderboard payload' });
  }
});

// Authoritative Multiplayer Game Room Class
interface NetworkPlayer {
  ws: WebSocket;
  info: LobbyPlayer;
  state: PlayerState;
}

class GameRoom {
  public id: string;
  public players: Map<string, NetworkPlayer> = new Map();
  public hostId: string = '';
  public status: 'lobby' | 'countdown' | 'playing' | 'game_over' | 'victory' = 'lobby';
  public currentWave: number = 0;
  public waveStatus: 'fighting' | 'intermission' = 'intermission';
  public waveTimer: number = 5.0;
  public zombies: ZombieEntity[] = [];
  public pickups: PickupEntity[] = [];
  public obstacles = generateCityObstacles();
  public tickNumber: number = 0;
  public zombiesSpawnedInWave: number = 0;
  public totalZombiesInWave: number = 0;
  public spawnTimer: number = 0;
  public activeBoss: ZombieEntity | null = null;
  public startTime: number = 0;
  private intervalId: NodeJS.Timeout | null = null;

  constructor(id: string) {
    this.id = id;
  }

  public addPlayer(ws: WebSocket, playerId: string, name: string, skin: PlayerState['skin']): boolean {
    if (this.players.size >= 4 || this.status === 'playing') {
      return false;
    }
    const isHost = this.players.size === 0;
    if (isHost) this.hostId = playerId;

    const spawnPositions = [
      { x: 950, y: 650 },
      { x: 1050, y: 650 },
      { x: 950, y: 750 },
      { x: 1050, y: 750 }
    ];
    const spawn = spawnPositions[this.players.size % 4];

    const state: PlayerState = {
      id: playerId,
      name,
      color: '#06b6d4',
      skin,
      x: spawn.x,
      y: spawn.y,
      vx: 0,
      vy: 0,
      angle: 0,
      hp: 100,
      maxHp: 100,
      armor: 25,
      maxArmor: 100,
      stamina: 100,
      maxStamina: 100,
      isSprinting: false,
      scrap: 50,
      score: 0,
      kills: 0,
      damageDealt: 0,
      revives: 0,
      isDowned: false,
      downedTimer: 30,
      isDead: false,
      beingRevivedBy: null,
      reviveProgress: 0,
      selectedWeapon: 'pistol',
      weapons: {
        melee: { unlocked: true, ammo: 999, reserveAmmo: 999 },
        pistol: { unlocked: true, ammo: 12, reserveAmmo: 48 },
        shotgun: { unlocked: false, ammo: 0, reserveAmmo: 0 },
        rifle: { unlocked: false, ammo: 0, reserveAmmo: 0 },
        sniper: { unlocked: false, ammo: 0, reserveAmmo: 0 },
        flamethrower: { unlocked: false, ammo: 0, reserveAmmo: 0 },
        laser: { unlocked: false, ammo: 0, reserveAmmo: 0 },
        bazooka: { unlocked: false, ammo: 0, reserveAmmo: 0 }
      },
      grenades: 2,
      maxGrenades: 6,
      upgrades: {
        damageTier: 0,
        reloadTier: 0,
        capacityTier: 0,
        speedTier: 0,
        scavengerTier: 0
      },
      flashlightOn: true,
      isReloading: false,
      reloadProgress: 0,
      lastFireTime: 0,
      flashTimer: 0,
      recoilAngle: 0,
      footstepTimer: 0,
      footstepFrame: 0
    };

    const info: LobbyPlayer = {
      id: playerId,
      name,
      skin,
      isHost,
      isReady: isHost,
      ping: 20
    };

    this.players.set(playerId, { ws, info, state });
    this.broadcastLobbyUpdate();
    return true;
  }

  public removePlayer(playerId: string) {
    this.players.delete(playerId);
    if (this.players.size === 0) {
      this.destroy();
      return;
    }
    // Reassign host if host left
    if (this.hostId === playerId) {
      const nextPlayer = this.players.values().next().value;
      if (nextPlayer) {
        this.hostId = nextPlayer.info.id;
        nextPlayer.info.isHost = true;
      }
    }
    this.broadcastLobbyUpdate();
  }

  public broadcast(msg: ServerMessage) {
    const data = JSON.stringify(msg);
    for (const player of this.players.values()) {
      if (player.ws.readyState === WebSocket.OPEN) {
        player.ws.send(data);
      }
    }
  }

  public broadcastLobbyUpdate() {
    const playersList = Array.from(this.players.values()).map(p => p.info);
    this.broadcast({ type: 'room_update', players: playersList });
  }

  public startGame() {
    this.status = 'playing';
    this.startTime = Date.now();
    this.currentWave = 0;
    this.setupWave(0);
    this.broadcast({ type: 'game_start', seed: 42 });

    // Run authoritative tick loop at 20 ticks per second (50ms)
    this.intervalId = setInterval(() => this.tick(0.05), 50);
  }

  public setupWave(waveIdx: number) {
    if (waveIdx >= WAVE_CONFIGS.length) {
      this.status = 'victory';
      this.broadcast({
        type: 'game_victory',
        stats: this.calculateMatchStats()
      });
      return;
    }
    this.currentWave = waveIdx;
    const cfg = WAVE_CONFIGS[waveIdx];
    this.waveStatus = 'intermission';
    this.waveTimer = cfg.intermissionDuration;
    this.zombiesSpawnedInWave = 0;
    this.totalZombiesInWave = cfg.walkers + cfg.runners + cfg.bloaters + cfg.brutes + (cfg.hasBoss ? 1 : 0);
  }

  public tick(dt: number) {
    this.tickNumber++;

    // 1. Wave timer & Spawning
    const cfg = WAVE_CONFIGS[this.currentWave];
    if (this.waveStatus === 'intermission') {
      this.waveTimer -= dt;
      if (this.waveTimer <= 0) {
        this.waveStatus = 'fighting';
      }
    } else {
      // Fighting
      if (this.zombiesSpawnedInWave < this.totalZombiesInWave) {
        this.spawnTimer += dt;
        if (this.zombies.length < 40 && this.spawnTimer >= 0.5) {
          this.spawnTimer = 0;
          this.spawnZombie(cfg);
        }
      } else if (this.zombies.length === 0 && (!cfg.hasBoss || (this.activeBoss && this.activeBoss.isDead))) {
        // Wave clear
        this.setupWave(this.currentWave + 1);
      }
    }

    // 2. Update Zombies AI
    const livingPlayers = Array.from(this.players.values()).filter(p => !p.state.isDead);
    if (livingPlayers.length === 0) {
      this.status = 'game_over';
      this.broadcast({ type: 'game_over', stats: this.calculateMatchStats() });
      if (this.intervalId) clearInterval(this.intervalId);
      return;
    }

    for (const z of this.zombies) {
      // Find closest living player
      let closest: NetworkPlayer | null = null;
      let minDist = Infinity;
      for (const p of livingPlayers) {
        const d = Math.hypot(p.state.x - z.x, p.state.y - z.y);
        if (d < minDist) {
          minDist = d;
          closest = p;
        }
      }

      if (closest) {
        const dx = closest.state.x - z.x;
        const dy = closest.state.y - z.y;
        z.angle = Math.atan2(dy, dx);
        z.walkFrame += dt;

        if (z.attackTimer > 0) z.attackTimer -= dt;

        if (minDist <= z.attackRange + 10) {
          if (z.attackTimer <= 0) {
            z.attackTimer = z.attackCooldown;
            closest.state.hp = Math.max(0, closest.state.hp - z.damage);
            if (closest.state.hp <= 0 && !closest.state.isDowned) {
              closest.state.isDowned = true;
              closest.state.downedTimer = 25;
            }
          }
        } else {
          const moveDist = z.speed * dt;
          const resolved = moveWithCollision(
            z.x,
            z.y,
            Math.cos(z.angle) * moveDist,
            Math.sin(z.angle) * moveDist,
            z.radius,
            this.obstacles
          );
          z.x = resolved.x;
          z.y = resolved.y;
        }
      }
    }

    // 2.5 Authoritative Pickup Collection
    for (let i = this.pickups.length - 1; i >= 0; i--) {
      const pickup = this.pickups[i];
      for (const p of this.players.values()) {
        if (!p.state.isDead && Math.hypot(p.state.x - pickup.x, p.state.y - pickup.y) < pickup.radius + 20) {
          if (pickup.type === 'medkit') {
            p.state.hp = Math.min(p.state.maxHp, p.state.hp + pickup.amount);
            if (p.state.isDowned) {
              p.state.isDowned = false;
              p.state.downedTimer = 25;
            }
          } else if (pickup.type === 'ammo') {
            for (const key of Object.keys(p.state.weapons) as WeaponType[]) {
              const slot = p.state.weapons[key];
              if (slot && slot.unlocked && key !== 'melee') {
                const cfg = WEAPONS[key];
                slot.reserveAmmo = Math.min(cfg.maxReserveAmmo, slot.reserveAmmo + Math.round(cfg.maxReserveAmmo * 0.35));
              }
            }
          } else if (pickup.type === 'grenade_pack') {
            p.state.grenades = Math.min(p.state.maxGrenades, p.state.grenades + pickup.amount);
          } else if (pickup.type === 'weapon_crate' && pickup.weaponContained) {
            const slot = p.state.weapons[pickup.weaponContained];
            if (slot) {
              const cfg = WEAPONS[pickup.weaponContained];
              slot.unlocked = true;
              slot.ammo = cfg.magazineSize;
              slot.reserveAmmo = Math.round(cfg.maxReserveAmmo * 0.6);
            }
          }
          this.pickups.splice(i, 1);
          break;
        }
      }
    }

    // 3. Update Players Downed timers & revives
    for (const p of this.players.values()) {
      if (p.state.isDowned && !p.state.isDead) {
        p.state.downedTimer -= dt;
        if (p.state.downedTimer <= 0) {
          p.state.isDead = true;
        }
      }
    }

    // 4. Broadcast Authoritative Tick Packet
    const playersPayload = Array.from(this.players.values()).map(p => ({
      id: p.state.id,
      name: p.state.name,
      skin: p.state.skin,
      x: Math.round(p.state.x),
      y: Math.round(p.state.y),
      angle: Number(p.state.angle.toFixed(2)),
      hp: Math.round(p.state.hp),
      maxHp: p.state.maxHp,
      isDowned: p.state.isDowned,
      isDead: p.state.isDead,
      selectedWeapon: p.state.selectedWeapon,
      weapons: p.state.weapons,
      score: p.state.score,
      kills: p.state.kills
    }));

    const zombiesPayload = this.zombies.map(z => ({
      id: z.id,
      type: z.type,
      x: Math.round(z.x),
      y: Math.round(z.y),
      angle: Number(z.angle.toFixed(2)),
      hp: Math.round(z.hp),
      maxHp: z.maxHp,
      skinVariant: z.skinVariant,
      hitFlashTimer: z.hitFlashTimer,
      radius: z.radius
    }));

    const bossInfo = this.activeBoss
      ? {
          active: true,
          hp: Math.round(this.activeBoss.hp),
          maxHp: this.activeBoss.maxHp,
          name: ZOMBIE_TEMPLATES.boss.nameVI
        }
      : undefined;

    this.broadcast({
      type: 'game_tick',
      tick: this.tickNumber,
      wave: this.currentWave + 1,
      waveStatus: this.waveStatus,
      waveTimer: Math.ceil(this.waveTimer),
      players: playersPayload,
      zombies: zombiesPayload,
      pickups: this.pickups,
      bossInfo
    });
  }

  private spawnZombie(cfg: typeof WAVE_CONFIGS[0]) {
    let type: ZombieType = 'walker';
    const idx = this.zombiesSpawnedInWave;
    if (cfg.hasBoss && idx === 0) type = 'boss';
    else if (idx < cfg.brutes) type = 'brute';
    else if (idx < cfg.brutes + cfg.bloaters) type = 'bloater';
    else if (idx < cfg.brutes + cfg.bloaters + cfg.runners) type = 'runner';

    const template = ZOMBIE_TEMPLATES[type];
    const livingPlayers = Array.from(this.players.values()).filter(p => !p.state.isDead);
    const anchor = livingPlayers.length > 0 ? livingPlayers[Math.floor(Math.random() * livingPlayers.length)].state : null;
    const centerX = anchor ? anchor.x : 1200;
    const centerY = anchor ? anchor.y : 900;
    const safePos = findSafeSpawnPosition(centerX, centerY, 680, 920, template.radius, this.obstacles);

    const zombie: ZombieEntity = {
      id: `z_${this.tickNumber}_${Math.random()}`,
      type,
      x: safePos.x,
      y: safePos.y,
      vx: 0,
      vy: 0,
      angle: 0,
      hp: template.maxHp,
      maxHp: template.maxHp,
      speed: template.speed,
      damage: template.damage,
      attackRange: template.attackRange,
      attackCooldown: template.attackCooldown,
      attackTimer: 0,
      radius: template.radius,
      scoreValue: template.scoreValue,
      skinVariant: Math.floor(Math.random() * 5),
      hitFlashTimer: 0,
      walkFrame: 0,
      isAttacking: false,
      isDead: false,
      deathTimer: 0
    };

    if (type === 'boss') this.activeBoss = zombie;
    this.zombies.push(zombie);
    this.zombiesSpawnedInWave++;
  }

  public handlePlayerInput(playerId: string, input: any) {
    const player = this.players.get(playerId);
    if (!player || player.state.isDead) return;

    const p = player.state;
    p.angle = input.aimAngle;

    if (!p.isDowned) {
      const speed = input.isSprinting && p.stamina > 10 ? 230 : 160;
      const moveX = input.dx * speed * 0.05;
      const moveY = input.dy * speed * 0.05;

      if (input.dx !== 0 || input.dy !== 0) {
        const res = moveWithCollision(p.x, p.y, moveX, moveY, 14, this.obstacles);
        p.x = res.x;
        p.y = res.y;
      }

      if (input.switchWeapon) {
        p.selectedWeapon = input.switchWeapon;
      }

      // Firing Authoritative Logic
      if (input.isFiring) {
        const wep = WEAPONS[p.selectedWeapon];
        const curWep = p.weapons[p.selectedWeapon];
        const now = Date.now();
        if (now - p.lastFireTime >= 1000 / wep.fireRate && (curWep.ammo > 0 || p.selectedWeapon === 'melee')) {
          p.lastFireTime = now;
          if (p.selectedWeapon !== 'melee') curWep.ammo--;

          // Raycast / Projectile damage against zombies
          for (let i = 0; i < wep.pellets; i++) {
            const spread = (Math.random() - 0.5) * wep.spread;
            const shootAngle = p.angle + spread;
            const shootDirX = Math.cos(shootAngle);
            const shootDirY = Math.sin(shootAngle);

            for (let j = this.zombies.length - 1; j >= 0; j--) {
              const z = this.zombies[j];
              const zx = z.x - p.x;
              const zy = z.y - p.y;
              const dot = zx * shootDirX + zy * shootDirY;
              if (dot > 0 && dot < wep.range) {
                const perp = Math.abs(zx * shootDirY - zy * shootDirX);
                if (perp < z.radius + 12) {
                  z.hp -= wep.damage;
                  z.hitFlashTimer = 0.08;
                  p.damageDealt += wep.damage;

                  if (z.hp <= 0) {
                    p.kills++;
                    p.score += z.scoreValue;
                    z.isDead = true;
                    if (Math.random() < 0.25) {
                      this.pickups.push({
                        id: `p_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
                        type: Math.random() < 0.4 ? 'medkit' : 'ammo',
                        x: z.x,
                        y: z.y,
                        radius: 12,
                        amount: 35,
                        bobTimer: 0
                      });
                    }
                    this.zombies.splice(j, 1);
                  }
                  break;
                }
              }
            }
          }
        }
      }

      // Revive nearby downed teammate
      if (input.interact) {
        for (const other of this.players.values()) {
          if (other.state.id !== p.id && other.state.isDowned && !other.state.isDead) {
            const dist = Math.hypot(p.x - other.state.x, p.y - other.state.y);
            if (dist < 45) {
              other.state.reviveProgress += 0.05 / 2.0; // 2 seconds to revive
              if (other.state.reviveProgress >= 1.0) {
                other.state.isDowned = false;
                other.state.hp = 40;
                other.state.reviveProgress = 0;
                p.revives++;
              }
            }
          }
        }
      }
    }
  }

  private calculateMatchStats(): GameEndStats {
    let kills = 0;
    let damage = 0;
    let revives = 0;
    let score = 0;
    for (const p of this.players.values()) {
      kills += p.state.kills;
      damage += p.state.damageDealt;
      revives += p.state.revives;
      score += p.state.score;
    }
    return {
      waveReached: this.currentWave + 1,
      totalKills: kills,
      totalDamage: damage,
      survivalTimeSeconds: Math.floor((Date.now() - this.startTime) / 1000),
      revives,
      score
    };
  }

  public destroy() {
    if (this.intervalId) clearInterval(this.intervalId);
    rooms.delete(this.id);
  }
}

const rooms = new Map<string, GameRoom>();

// WebSocket Server
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws: WebSocket) => {
  let currentRoomId: string | null = null;
  let playerId: string = `p_${Math.random().toString(36).substring(2, 9)}`;

  ws.on('message', (data: string) => {
    try {
      const msg: ClientMessage = JSON.parse(data.toString());

      if (msg.type === 'create_room') {
        const roomId = Math.random().toString(36).substring(2, 7).toUpperCase();
        const room = new GameRoom(roomId);
        rooms.set(roomId, room);
        currentRoomId = roomId;
        room.addPlayer(ws, playerId, msg.playerName || 'Survivor', msg.skin || 'cyan');
        ws.send(
          JSON.stringify({
            type: 'room_joined',
            roomId,
            playerId,
            isHost: true,
            players: Array.from(room.players.values()).map(p => p.info)
          })
        );
      } else if (msg.type === 'join_room') {
        const room = rooms.get(msg.roomId.toUpperCase());
        if (!room) {
          ws.send(JSON.stringify({ type: 'error', message: 'Không tìm thấy phòng!' }));
          return;
        }
        const joined = room.addPlayer(ws, playerId, msg.playerName || 'Survivor', msg.skin || 'cyan');
        if (!joined) {
          ws.send(JSON.stringify({ type: 'error', message: 'Phòng đã đầy hoặc đang chơi!' }));
          return;
        }
        currentRoomId = room.id;
        ws.send(
          JSON.stringify({
            type: 'room_joined',
            roomId: room.id,
            playerId,
            isHost: room.hostId === playerId,
            players: Array.from(room.players.values()).map(p => p.info)
          })
        );
      } else if (msg.type === 'toggle_ready' && currentRoomId) {
        const room = rooms.get(currentRoomId);
        if (room) {
          const player = room.players.get(playerId);
          if (player) {
            player.info.isReady = !player.info.isReady;
            room.broadcastLobbyUpdate();
          }
        }
      } else if (msg.type === 'start_game' && currentRoomId) {
        const room = rooms.get(currentRoomId);
        if (room && room.hostId === playerId) {
          room.startGame();
        }
      } else if (msg.type === 'player_input' && currentRoomId) {
        const room = rooms.get(currentRoomId);
        if (room && room.status === 'playing') {
          room.handlePlayerInput(playerId, msg.input);
        }
      }
    } catch (e) {
      console.error('Error parsing client message:', e);
    }
  });

  ws.on('close', () => {
    if (currentRoomId) {
      const room = rooms.get(currentRoomId);
      if (room) {
        room.removePlayer(playerId);
      }
    }
  });
});

// Setup Vite middleware in dev or static files in production
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(__dirname, 'dist')));
    app.get('*', (req, res) => {
      res.sendFile(path.join(__dirname, 'dist', 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[DEAD PIXEL SERVER] Running on port ${PORT}`);
  });
}

startServer().catch(err => {
  console.error('Failed to start server:', err);
});
