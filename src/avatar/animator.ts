// Аниматор аватара: один AnimationMixer на модель, анимации по слотам (anim-store.ts).
//
// Универсальность. Кости модели и анимации сопоставляются по именам, приведённым к именам костей VRM
// (Mixamo «mixamorig:LeftArm», VRoid «J_Bip_L_UpperArm», обычные «LeftUpperArm», «thigh_l»… → leftUpperArm).
// Повороты переносятся через позу покоя в общем пространстве (pivot), поэтому одна и та же анимация
// ложится и на VRM, и на FBX с другой стойкой покоя. Таз двигается только по высоте: без ухода вбок,
// её положение на экране задаёт физика пета.
//
// Память. Файл анимации читается из IndexedDB только когда его слот впервые понадобился; после разбора
// от него остаются лишь ключи поворотов (сцена FBX, геометрия и текстуры сразу освобождаются), клип
// дополнительно ужимается (optimize). При смене модели всё выгружается из микшера (dispose).

import * as THREE from "three";
import { FBXLoader } from "three/addons/loaders/FBXLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { VRM } from "@pixiv/three-vrm";
import { ANIM_SLOTS, getAnimData, type AnimEntry, type AnimSlot } from "./anim-store";

// ---------- Имена костей ----------

const CENTRAL: Record<string, string> = {
  hips: "hips",
  pelvis: "hips",
  hip: "hips",
  spine: "spine",
  spine1: "chest",
  chest: "chest",
  spine2: "upperChest",
  upperchest: "upperChest",
  neck: "neck",
  head: "head",
};

const SIDED: Record<string, string> = {
  shoulder: "Shoulder",
  clavicle: "Shoulder",
  arm: "UpperArm",
  upperarm: "UpperArm",
  forearm: "LowerArm",
  lowerarm: "LowerArm",
  hand: "Hand",
  upleg: "UpperLeg",
  upperleg: "UpperLeg",
  thigh: "UpperLeg",
  leg: "LowerLeg",
  lowerleg: "LowerLeg",
  calf: "LowerLeg",
  shin: "LowerLeg",
  foot: "Foot",
  toebase: "Toes",
  toes: "Toes",
  toe: "Toes",
};

const FINGERS: Record<string, [string, string, string]> = {
  thumb: ["ThumbMetacarpal", "ThumbProximal", "ThumbDistal"],
  index: ["IndexProximal", "IndexIntermediate", "IndexDistal"],
  middle: ["MiddleProximal", "MiddleIntermediate", "MiddleDistal"],
  ring: ["RingProximal", "RingIntermediate", "RingDistal"],
  pinky: ["LittleProximal", "LittleIntermediate", "LittleDistal"],
  little: ["LittleProximal", "LittleIntermediate", "LittleDistal"],
};

/** Имя кости любого рига → имя кости VRM (hips, leftUpperArm…), или null, если кость не нужна. */
export function canonBone(raw: string): string | null {
  let n = raw.toLowerCase();
  n = n.replace(/^.*mixamorig\d*/, "").replace(/^normalized_/, "").replace(/^j_bip_/, "");
  n = n.replace(/^(def|org|bip0?1|armature)[^a-z0-9]?/, "");
  let tokens = n.split(/[^a-z0-9]+/).filter(Boolean);
  let side = "";
  tokens = tokens.filter((t) => {
    if (t === "l" || t === "left") return !(side = "left");
    if (t === "r" || t === "right") return !(side = "right");
    if (t === "c") return false;
    return true;
  });
  let base = tokens.join("");
  if (!side) {
    const m = /^(left|right)(.+)$/.exec(base);
    if (m) {
      side = m[1];
      base = m[2];
    }
  }
  if (!side) return CENTRAL[base] ?? null;
  if (SIDED[base]) return side + SIDED[base];
  const f = /^(?:hand)?(thumb|index|middle|ring|pinky|little)([123])$/.exec(base);
  if (f) return side + FINGERS[f[1]][Number(f[2]) - 1];
  return null;
}

/** Кости VRM для аниматора: нормализованные, их и двигает микшер (vrm.update копирует их в настоящие). */
export function collectVrmTargets(vrm: VRM): Map<string, THREE.Object3D> {
  const out = new Map<string, THREE.Object3D>();
  const names = new Set<string>([...Object.values(CENTRAL)]);
  for (const side of ["left", "right"]) {
    for (const s of Object.values(SIDED)) names.add(side + s);
    for (const f of Object.values(FINGERS)) for (const s of f) names.add(side + s);
  }
  for (const name of names) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const node = vrm.humanoid?.getNormalizedBoneNode(name as any);
    if (node) out.set(name, node);
  }
  return out;
}

/** Кости обычной модели (FBX и т.п.) по их именам. Первая подходящая кость побеждает. */
export function collectBoneTargets(root: THREE.Object3D): Map<string, THREE.Object3D> {
  const out = new Map<string, THREE.Object3D>();
  root.traverse((o) => {
    if (!(o as THREE.Bone).isBone) return;
    const key = canonBone(o.name);
    if (key && !out.has(key)) out.set(key, o);
  });
  return out;
}

// ---------- Разбор файла анимации ----------

// Текстуры из файлов анимаций не нужны: вместо их загрузки отдаём пустую картинку.
const EMPTY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const manager = new THREE.LoadingManager();
manager.setURLModifier((url) => (url.startsWith("data:") || url.startsWith("blob:") ? url : EMPTY_PNG));

async function parseAnim(name: string, data: ArrayBuffer): Promise<{ scene: THREE.Object3D; clip: THREE.AnimationClip } | null> {
  const lower = name.toLowerCase();
  let scene: THREE.Object3D;
  let clips: THREE.AnimationClip[];
  if (lower.endsWith(".fbx")) {
    scene = new FBXLoader(manager).parse(data, "");
    clips = scene.animations;
  } else {
    const gltf = await new GLTFLoader(manager).parseAsync(data, "");
    scene = gltf.scene;
    clips = gltf.animations;
  }
  const clip = clips.reduce<THREE.AnimationClip | null>((best, c) => (!best || c.duration > best.duration ? c : best), null);
  if (!clip) {
    freeScene(scene);
    return null;
  }
  return { scene, clip };
}

function freeScene(root: THREE.Object3D): void {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry?.dispose();
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (!m) continue;
      for (const v of Object.values(m)) if (v instanceof THREE.Texture) v.dispose();
      m.dispose();
    }
  });
}

// ---------- Аниматор ----------

interface BoneRest {
  node: THREE.Object3D;
  restQ: THREE.Quaternion;
  restP: THREE.Vector3;
  /** Мировые (в пространстве pivot) повороты покоя кости и её родителя. */
  worldQ: THREE.Quaternion;
  parentWorldInv: THREE.Quaternion;
  /** Пространство pivot → локальное пространство родителя (для позиции таза). */
  parentInv: THREE.Matrix4;
  /** Положение кости в пространстве pivot в покое. */
  pivotPos: THREE.Vector3;
}

interface Loaded {
  clip: THREE.AnimationClip;
  /** Высота таза над землёй в последнем кадре, доля роста модели (для посадки на окно). */
  hipsFrac: number;
}

const FADE: Record<AnimSlot, number> = { idle: 0.4, drag: 0.15, fall: 0.2, land: 0.1, sit: 0.35 };
/** Если в слоте ничего нет, что играть вместо него. Пусто: процедурное дыхание без анимации. */
const FALLBACK: Record<AnimSlot, AnimSlot[]> = {
  idle: ["idle"],
  drag: ["drag", "idle"],
  fall: ["fall", "idle"], // не «перетаскивание»: иначе в полёте машет руками, как в руке
  land: ["land"],
  sit: ["sit", "idle"],
};
const LOOP: Record<string, boolean> = Object.fromEntries(ANIM_SLOTS.map((s) => [s.id, s.loop]));

export class Animator {
  private readonly mixer: THREE.AnimationMixer;
  private readonly rest = new Map<string, BoneRest>();
  private readonly ground: number;
  private readonly height: number;

  private lib: AnimEntry[] = [];
  /** id → клип; null, если файл не разобрался или не подошёл к модели (больше не пробуем). */
  private readonly clips = new Map<string, Loaded | null>();
  private readonly pending = new Map<string, Promise<Loaded | null>>();

  private want: AnimSlot = "idle";
  private cur: { slot: AnimSlot; id: string; action: THREE.AnimationAction; then: boolean } | null = null;
  /** Действия, которые затухают после перехода: останавливаем их, когда затухание кончилось. */
  private fading: { action: THREE.AnimationAction; left: number }[] = [];
  private token = 0;
  private disposed = false;

  constructor(
    private readonly root: THREE.Object3D,
    space: THREE.Object3D,
    targets: Map<string, THREE.Object3D>,
  ) {
    this.mixer = new THREE.AnimationMixer(root);
    this.mixer.addEventListener("finished", this.onFinished);

    space.updateMatrixWorld(true);
    const spaceInv = space.matrixWorld.clone().invert();
    const spaceQInv = space.getWorldQuaternion(new THREE.Quaternion()).invert();
    for (const [key, node] of targets) {
      const parent = node.parent ?? space;
      this.rest.set(key, {
        node,
        restQ: node.quaternion.clone(),
        restP: node.position.clone(),
        worldQ: node.getWorldQuaternion(new THREE.Quaternion()).premultiply(spaceQInv),
        parentWorldInv: parent.getWorldQuaternion(new THREE.Quaternion()).premultiply(spaceQInv).invert(),
        parentInv: spaceInv.clone().multiply(parent.matrixWorld).invert(),
        pivotPos: new THREE.Vector3().setFromMatrixPosition(spaceInv.clone().multiply(node.matrixWorld)),
      });
    }
    const box = new THREE.Box3().setFromObject(root).applyMatrix4(spaceInv);
    this.ground = box.isEmpty() ? 0 : box.min.y;
    this.height = box.isEmpty() ? 1 : Math.max(1e-6, box.max.y - box.min.y);
  }

  /** Новый список анимаций (из вкладки). Выгружает удалённые и переигрывает текущий слот. */
  setLibrary(list: AnimEntry[]): void {
    const ids = new Set(list.map((e) => e.id));
    for (const [id, loaded] of this.clips) {
      if (ids.has(id)) continue;
      if (loaded) {
        if (this.cur?.id === id) this.stop();
        this.mixer.uncacheClip(loaded.clip);
      }
      this.clips.delete(id);
    }
    this.lib = list;
    const stillFits = this.cur && list.some((e) => e.id === this.cur?.id && e.slot === this.cur.slot);
    if (!stillFits) this.start(this.want);
  }

  setState(slot: AnimSlot): void {
    if (slot === this.want) return;
    const from = this.want;
    this.want = slot;
    if (from === "fall" && (slot === "idle" || slot === "sit") && this.available("land")) this.start("land", true);
    else this.start(slot);
  }

  /** На сколько (доля роста модели) таз выше земли в позе сидения; 0, если сейчас не сидит. */
  /** Играет ли клип прямо сейчас. */
  get playing(): boolean {
    return this.cur !== null;
  }

  seatHipsFrac(): number {
    if (this.cur?.slot !== "sit") return 0;
    return this.clips.get(this.cur.id)?.hipsFrac ?? 0;
  }

  /** Двигает анимацию. true, если сейчас играет клип (тогда процедурная поза не нужна). */
  update(dt: number): boolean {
    if (!this.cur && this.fading.length === 0) return false;
    this.mixer.update(dt);
    if (this.fading.length) {
      this.fading = this.fading.filter((f) => {
        f.left -= dt;
        if (f.left > 0) return true;
        f.action.stop();
        return false;
      });
    }
    return this.cur !== null;
  }

  dispose(): void {
    this.disposed = true;
    this.token++;
    this.mixer.removeEventListener("finished", this.onFinished);
    this.mixer.stopAllAction();
    for (const loaded of this.clips.values()) if (loaded) this.mixer.uncacheClip(loaded.clip);
    this.mixer.uncacheRoot(this.root);
    this.clips.clear();
    this.pending.clear();
    this.cur = null;
    this.fading = [];
    this.resetPose();
  }

  // ---------- Внутреннее ----------

  private usable(slot: AnimSlot): AnimEntry[] {
    return this.lib.filter((e) => e.slot === slot && this.clips.get(e.id) !== null);
  }

  private available(slot: AnimSlot): boolean {
    return this.usable(slot).length > 0;
  }

  private start(slot: AnimSlot, then = false): void {
    if (this.disposed) return;
    const real = FALLBACK[slot].find((s) => this.available(s));
    // Тот же единственный зацикленный клип уже играет (падение без своей анимации → покой → покой):
    // не перезапускаем его с начала, иначе рывок.
    if (real && !then && this.cur?.slot === real && LOOP[real] && this.usable(real).length === 1) {
      this.token++; // отменяем загрузку, если она шла для другого слота
      return;
    }
    const token = ++this.token;
    if (!real) {
      this.stop();
      return;
    }
    let options = this.usable(real);
    if (options.length > 1 && this.cur) options = options.filter((e) => e.id !== this.cur?.id);
    const entry = options[Math.floor(Math.random() * options.length)];
    void this.load(entry).then((loaded) => {
      if (token !== this.token || this.disposed) return;
      if (!loaded) this.start(slot, then); // файл не подошёл: он помечен и больше не выбирается
      else this.play(real, entry.id, loaded.clip, then);
    });
  }

  private play(slot: AnimSlot, id: string, clip: THREE.AnimationClip, then: boolean): void {
    const once = !LOOP[slot] || this.usable(slot).length > 1; // несколько вариантов: по одному разу и следующий
    const action = this.mixer.clipAction(clip);
    const prev = this.cur?.action ?? null;
    action.enabled = true;
    action.setLoop(once ? THREE.LoopOnce : THREE.LoopRepeat, Infinity);
    action.clampWhenFinished = once;
    action.reset();
    this.fading = this.fading.filter((f) => f.action !== action);
    const fade = FADE[slot];
    if (prev && prev !== action) {
      action.play();
      prev.crossFadeTo(action, fade, false);
      this.fading.push({ action: prev, left: fade });
    } else {
      action.setEffectiveWeight(1);
      if (!prev) action.fadeIn(fade);
      action.play();
    }
    this.cur = { slot, id, action, then };
  }

  private stop(): void {
    if (!this.cur && this.fading.length === 0) return;
    this.mixer.stopAllAction();
    this.cur = null;
    this.fading = [];
    this.resetPose();
  }

  private readonly onFinished = (e: { action: THREE.AnimationAction }): void => {
    const c = this.cur;
    if (!c || e.action !== c.action) return;
    // Разовая (приземление) закончилась: к тому, что нужно сейчас. Вариант покоя кончился: следующий.
    this.start(c.then ? this.want : c.slot);
  };

  private resetPose(): void {
    for (const r of this.rest.values()) {
      r.node.quaternion.copy(r.restQ);
      r.node.position.copy(r.restP);
    }
  }

  private load(entry: AnimEntry): Promise<Loaded | null> {
    if (this.clips.has(entry.id)) return Promise.resolve(this.clips.get(entry.id) ?? null);
    let p = this.pending.get(entry.id);
    if (!p) {
      p = (async () => {
        let loaded: Loaded | null = null;
        try {
          const data = await getAnimData(entry.id);
          const parsed = data ? await parseAnim(entry.name, data) : null;
          if (parsed) {
            loaded = this.retarget(parsed.scene, parsed.clip, entry.name);
            freeScene(parsed.scene);
          }
        } catch (err) {
          console.error(`Анимация «${entry.name}» не загрузилась.`, err);
        }
        if (!loaded) console.warn(`Анимация «${entry.name}» не подошла к модели: не нашлось общих костей.`);
        if (!this.disposed && this.lib.some((e) => e.id === entry.id)) this.clips.set(entry.id, loaded);
        this.pending.delete(entry.id);
        return loaded;
      })();
      this.pending.set(entry.id, p);
    }
    return p;
  }

  /** Переносит клип со скелета файла на скелет модели. Оставляет только повороты и высоту таза. */
  private retarget(asset: THREE.Object3D, clip: THREE.AnimationClip, name: string): Loaded | null {
    asset.updateMatrixWorld(true);
    const assetBox = new THREE.Box3().setFromObject(asset);
    const srcGround = assetBox.isEmpty() ? 0 : Math.min(0, assetBox.min.y);

    const tracks: THREE.KeyframeTrack[] = [];
    const q = new THREE.Quaternion();
    const p = new THREE.Vector3();
    let hipsFrac = 0;

    // Масштаб высоты: рост таза модели / рост таза в файле.
    const hipsRest = this.rest.get("hips");
    let srcHips: THREE.Object3D | null = null;
    asset.traverse((o) => {
      if (!srcHips && canonBone(o.name) === "hips") srcHips = o;
    });
    const srcHipsY = srcHips ? (srcHips as THREE.Object3D).getWorldPosition(p).y - srcGround : 0;
    const k = hipsRest && srcHipsY > 1e-6 ? (hipsRest.pivotPos.y - this.ground) / srcHipsY : 0;

    for (const track of clip.tracks) {
      const { nodeName, propertyName } = THREE.PropertyBinding.parseTrackName(track.name);
      const key = canonBone(nodeName);
      const tgt = key ? this.rest.get(key) : undefined;
      const src = asset.getObjectByName(nodeName);
      if (!key || !tgt || !src) continue;

      if (propertyName === "quaternion") {
        const srcParentW = (src.parent ?? asset).getWorldQuaternion(new THREE.Quaternion());
        const srcRestWInv = src.getWorldQuaternion(new THREE.Quaternion()).invert();
        const v = new Float32Array(track.values.length);
        for (let i = 0; i < v.length; i += 4) {
          // Поворот кости в мире относительно её покоя → тот же поворот на кости модели.
          q.fromArray(track.values, i).premultiply(srcParentW).multiply(srcRestWInv);
          q.premultiply(tgt.parentWorldInv).multiply(tgt.worldQ);
          q.toArray(v, i);
        }
        tracks.push(new THREE.QuaternionKeyframeTrack(`${tgt.node.uuid}.quaternion`, track.times, v));
      } else if (propertyName === "position" && key === "hips" && k > 0) {
        const parentW = (src.parent ?? asset).matrixWorld;
        const v = new Float32Array(track.values.length);
        let lastY = 0;
        for (let i = 0; i < v.length; i += 3) {
          p.fromArray(track.values, i).applyMatrix4(parentW);
          const y = (p.y - srcGround) * k;
          lastY = y;
          // Только высота: по горизонтали таз остаётся на месте покоя.
          p.set(tgt.pivotPos.x, this.ground + y, tgt.pivotPos.z).applyMatrix4(tgt.parentInv);
          p.toArray(v, i);
        }
        hipsFrac = lastY / this.height;
        tracks.push(new THREE.VectorKeyframeTrack(`${tgt.node.uuid}.position`, track.times, v));
      }
    }
    if (tracks.length < 3) return null;
    const out = new THREE.AnimationClip(name, clip.duration, tracks);
    out.optimize();
    return { clip: out, hipsFrac };
  }
}
