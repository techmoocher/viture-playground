/** Minimal Three.js view: fixed neutral axes and an asymmetric object that turns with the head. */
import {
  AxesHelper, BoxGeometry, Color, ConeGeometry, DirectionalLight, Group, HemisphereLight, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial,
  PerspectiveCamera, Quaternion, Scene, WebGLRenderer,
} from 'three';
import type { Quat } from '../core/types.ts';
import type { Load } from '../record/diagnostic.ts';

/** The object's colour repeats the tracking badge. */
export type Tone = 'ok' | 'warn' | 'bad';
const COLOURS: Readonly<Record<Tone, Color>> = { ok: new Color(0x6fdc8c), warn: new Color(0xffb454), bad: new Color(0x59636b) };
/** Stand-ins for a game's cost, not a model of one: animated instances, and busy time on the main thread. */
const LOADS: Readonly<Record<Load, { boxes: number; busyMs: number }>> = {
  minimal: { boxes: 0, busyMs: 0 }, normal: { boxes: 2_000, busyMs: 2 }, heavy: { boxes: 20_000, busyMs: 6 },
};

export class HeadScene {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(35, 1, 0.1, 100);
  private readonly head = new Group();
  private readonly skin = new MeshStandardMaterial({ color: COLOURS.bad, roughness: 0.6 });
  private boxes: InstancedMesh | null = null;
  private busyMs = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new WebGLRenderer({ canvas, antialias: true });
    // Tracking frame NWU (x forward, y left, z up): the camera stands behind the head and looks forward.
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(-6, 1.2, 1.8);
    this.camera.lookAt(0, 0, 0);
    const sun = new DirectionalLight(0xffffff, 2.2);
    sun.position.set(-4, 3, 6);
    this.scene.add(new HemisphereLight(0xffffff, 0x334455, 1.4), sun, new AxesHelper(1.9));

    const part = (g: BoxGeometry | ConeGeometry, x: number, y: number, z: number, m = this.skin): Mesh => {
      const mesh = new Mesh(g, m);
      mesh.position.set(x, y, z);
      this.head.add(mesh);
      return mesh;
    };
    part(new BoxGeometry(0.7, 1.1, 0.8), 0, 0, 0);
    part(new ConeGeometry(0.22, 0.8, 24), 0.7, 0, 0, new MeshStandardMaterial({ color: 0x7db7ff })).rotation.z = -Math.PI / 2; // nose: +x
    part(new BoxGeometry(0.25, 0.5, 0.25), 0, 0.8, 0, new MeshStandardMaterial({ color: 0xd48bff })); // left ear only
    part(new BoxGeometry(0.2, 0.2, 0.45), -0.1, 0, 0.6); // top
    this.head.add(new AxesHelper(1.4));
    this.scene.add(this.head);
  }

  setLoad(load: Load): void {
    const { boxes, busyMs } = LOADS[load];
    this.busyMs = busyMs;
    if (this.boxes) { this.scene.remove(this.boxes); this.boxes.dispose(); this.boxes = null; }
    if (boxes) {
      this.boxes = new InstancedMesh(new BoxGeometry(0.03, 0.03, 0.03), new MeshStandardMaterial({ color: 0x223344 }), boxes);
      this.scene.add(this.boxes);
    }
  }

  render(q: Quat | null, tone: Tone, now: number): void {
    const { clientWidth: w, clientHeight: h } = this.renderer.domElement;
    const ratio = Math.min(devicePixelRatio, 2);
    if (this.renderer.domElement.width !== Math.floor(w * ratio) || this.renderer.domElement.height !== Math.floor(h * ratio)) {
      this.renderer.setPixelRatio(ratio);
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / Math.max(1, h);
      this.camera.updateProjectionMatrix();
    }
    if (q) this.head.quaternion.set(q[1], q[2], q[3], q[0]);
    this.skin.color.copy(COLOURS[tone]);
    if (this.boxes) this.animate(this.boxes, now);
    const until = performance.now() + this.busyMs;
    while (this.busyMs && performance.now() < until);
    this.renderer.render(this.scene, this.camera);
  }

  private animate(boxes: InstancedMesh, now: number): void {
    const [m, turn] = [new Matrix4(), new Quaternion()];
    for (let i = 0; i < boxes.count; i++) {
      const a = i * 2.399963 + now * 0.0001;
      const r = 1.5 + (i % 97) / 40;
      turn.set(0, 0, Math.sin(a / 2), Math.cos(a / 2));
      m.makeRotationFromQuaternion(turn).setPosition(3 + (i % 13) * 0.1, Math.cos(a) * r, Math.sin(a) * r);
      boxes.setMatrixAt(i, m);
    }
    boxes.instanceMatrix.needsUpdate = true;
  }
}
