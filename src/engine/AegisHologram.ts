import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import type { AcousticMetrics } from "../audio/AcousticAnalyzer";

export type BrainMode = "LOCAL_CORE" | "CLOUD_UPLINK";
export type BootStage = "idle" | "core" | "rings" | "ready";

interface ShieldRing {
  mesh: THREE.Mesh;
  material: THREE.MeshBasicMaterial;
  speedX: number;
  speedY: number;
  speedZ: number;
  baseOpacity: number;
}

const CYAN_PRIMARY = new THREE.Color(0x00e5ff);
const BLUE_SECONDARY = new THREE.Color(0x0055ff);
const AMBER_PRIMARY = new THREE.Color(0xff9100);
const AMBER_SECONDARY = new THREE.Color(0xff4d00);

const ACOUSTIC_VERTEX_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uBass;
  uniform float uMid;
  uniform float uTreble;
  uniform float uAmplitude;
  uniform float uPulse;

  varying float vDisplacement;
  varying vec3 vNormalDir;

  // Compact 3D trigonometric harmonic field for real-time audio displacement
  float harmonicNoise(vec3 p, float t) {
    float wave1 = sin(p.x * 3.4 + t * 2.2) * cos(p.y * 3.1 - t * 1.8) * sin(p.z * 3.6 + t * 1.5);
    float wave2 = sin(p.x * 7.2 - t * 3.6) * sin(p.y * 6.8 + t * 2.9) * cos(p.z * 7.5 - t * 3.1);
    float wave3 = cos(p.x * 12.0 + t * 5.0) * sin(p.y * 11.4 - t * 4.4);
    return wave1 * (0.14 + uBass * 0.42)
         + wave2 * (0.06 + uMid * 0.24)
         + wave3 * (0.02 + uTreble * 0.14);
  }

  void main() {
    vec3 dir = normalize(position);
    float disp = harmonicNoise(dir, uTime);
    disp += sin(length(position.xy) * 6.0 - uTime * 8.0) * uPulse * 0.16;

    vec3 displaced = position + dir * (disp + uAmplitude * 0.14);
    vDisplacement = disp;
    vNormalDir = normalize(normalMatrix * normal);

    gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
  }
`;

const ACOUSTIC_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uPrimaryColor;
  uniform vec3 uSecondaryColor;
  uniform float uAmplitude;
  uniform float uCoreOpacity;

  varying float vDisplacement;
  varying vec3 vNormalDir;

  void main() {
    float energy = clamp(abs(vDisplacement) * 3.0 + uAmplitude * 0.55, 0.0, 1.0);
    float fresnel = pow(1.0 - abs(vNormalDir.z), 1.6);
    vec3 col = mix(uSecondaryColor, uPrimaryColor, clamp(energy + fresnel * 0.6, 0.0, 1.0));
    float alpha = (0.42 + energy * 0.52) * uCoreOpacity;
    gl_FragColor = vec4(col * (1.05 + energy * 0.55), alpha);
  }
`;

export class AegisHologram {
  private container: HTMLElement;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private renderer: THREE.WebGLRenderer;
  private composer: EffectComposer;
  private bloomPass: UnrealBloomPass;

  private rootGroup: THREE.Group;
  private ringsGroup: THREE.Group;
  private acousticSphere: THREE.Mesh;
  private acousticUniforms: {
    uTime: { value: number };
    uBass: { value: number };
    uMid: { value: number };
    uTreble: { value: number };
    uAmplitude: { value: number };
    uPulse: { value: number };
    uPrimaryColor: { value: THREE.Color };
    uSecondaryColor: { value: THREE.Color };
    uCoreOpacity: { value: number };
  };
  private innerGlowMesh: THREE.Mesh;
  private innerGlowMaterial: THREE.MeshBasicMaterial;
  private hitSphere: THREE.Mesh;

  private shieldRings: ShieldRing[] = [];
  private degreeDial: THREE.InstancedMesh;
  private degreeDialMaterial: THREE.MeshBasicMaterial;
  private particleCloud: THREE.Points;
  private particleMaterial: THREE.PointsMaterial;
  private particleBasePositions: Float32Array;
  private scanRing: THREE.Mesh;
  private scanRingMaterial: THREE.MeshBasicMaterial;
  private scanEndTime = 0;

  private targetPrimary = CYAN_PRIMARY.clone();
  private targetSecondary = BLUE_SECONDARY.clone();
  private currentPrimary = CYAN_PRIMARY.clone();
  private currentSecondary = BLUE_SECONDARY.clone();

  private pointerX = 0;
  private pointerY = 0;
  private smoothPointerX = 0;
  private smoothPointerY = 0;

  private clock = new THREE.Clock();
  private executePulseEnd = 0;
  private bootCoreTarget = 0;
  private bootCoreScale = 0.01;
  private bootRingsTarget = 0;
  private bootRingsScale = 0.01;
  private mode: BrainMode = "LOCAL_CORE";

  private raycaster = new THREE.Raycaster();
  private rafId = 0;

  constructor(container: HTMLElement) {
    this.container = container;

    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x020408);
    this.scene.fog = new THREE.FogExp2(0x020408, 0.045);

    this.camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 100);
    this.camera.position.set(0, 0, 8.4);

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: "high-performance",
      alpha: false,
    });
    this.renderer.setSize(width, height);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    container.appendChild(this.renderer.domElement);

    // Post-processing bloom tuned for crisp holographic glow without text washout
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(width, height),
      0.88, // strength
      0.52, // radius
      0.18  // threshold
    );
    this.composer.addPass(this.bloomPass);

    this.rootGroup = new THREE.Group();
    this.scene.add(this.rootGroup);

    this.ringsGroup = new THREE.Group();
    this.rootGroup.add(this.ringsGroup);

    // Layer 1: Inner Acoustic Sphere + custom vertex displacement shader
    this.acousticUniforms = {
      uTime: { value: 0 },
      uBass: { value: 0.2 },
      uMid: { value: 0.15 },
      uTreble: { value: 0.1 },
      uAmplitude: { value: 0.16 },
      uPulse: { value: 0 },
      uPrimaryColor: { value: this.currentPrimary.clone() },
      uSecondaryColor: { value: this.currentSecondary.clone() },
      uCoreOpacity: { value: 0 },
    };

    const acousticGeo = new THREE.IcosahedronGeometry(1.12, 4);
    const acousticMat = new THREE.ShaderMaterial({
      uniforms: this.acousticUniforms,
      vertexShader: ACOUSTIC_VERTEX_SHADER,
      fragmentShader: ACOUSTIC_FRAGMENT_SHADER,
      wireframe: true,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.acousticSphere = new THREE.Mesh(acousticGeo, acousticMat);
    this.acousticSphere.scale.setScalar(0.01);
    this.rootGroup.add(this.acousticSphere);

    // Inner core volumetric glow
    this.innerGlowMaterial = new THREE.MeshBasicMaterial({
      color: this.currentPrimary.clone(),
      transparent: true,
      opacity: 0.14,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.innerGlowMesh = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.62, 3),
      this.innerGlowMaterial
    );
    this.acousticSphere.add(this.innerGlowMesh);

    // Invisible raycast sphere for clicking the 3D core
    this.hitSphere = new THREE.Mesh(
      new THREE.SphereGeometry(1.45, 16, 16),
      new THREE.MeshBasicMaterial({ visible: false })
    );
    this.rootGroup.add(this.hitSphere);

    // Layer 2: Segmented Equatorial Shield Arcs
    this.buildShieldArcs();

    // Layer 3: 72-Tick Precision Degree Dial
    const { dial, material: dialMat } = this.buildDegreeDial();
    this.degreeDial = dial;
    this.degreeDialMaterial = dialMat;
    this.ringsGroup.add(this.degreeDial);

    // Layer 4: Ambient Data Particle Cloud (720 particles)
    const { points, material: pMat, basePositions } = this.buildParticleCloud(720);
    this.particleCloud = points;
    this.particleMaterial = pMat;
    this.particleBasePositions = basePositions;
    this.rootGroup.add(this.particleCloud);

    // Optical Vision Scan Ring (hidden until triggerOpticalScan)
    this.scanRingMaterial = new THREE.MeshBasicMaterial({
      color: AMBER_PRIMARY.clone(),
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.scanRing = new THREE.Mesh(
      new THREE.TorusGeometry(2.85, 0.024, 12, 96),
      this.scanRingMaterial
    );
    this.scanRing.rotation.x = Math.PI / 2;
    this.scanRing.visible = false;
    this.rootGroup.add(this.scanRing);

    this.ringsGroup.scale.setScalar(0.01);

    window.addEventListener("resize", this.handleResize);
    window.addEventListener("pointermove", this.handlePointerMove);
  }

  private buildShieldArcs(): void {
    const arcConfigs = [
      { radius: 1.62, tube: 0.016, arc: Math.PI * 1.15, tilt: [0.35, 0.2, 0], speeds: [0.18, 0.42, 0.12], opacity: 0.78, primary: true },
      { radius: 1.66, tube: 0.012, arc: Math.PI * 0.65, tilt: [0.35, 0.2, Math.PI], speeds: [0.18, 0.42, 0.12], opacity: 0.55, primary: false },
      { radius: 1.98, tube: 0.018, arc: Math.PI * 0.85, tilt: [-0.65, 0.4, 0.5], speeds: [-0.24, 0.16, -0.32], opacity: 0.72, primary: true },
      { radius: 2.04, tube: 0.012, arc: Math.PI * 0.55, tilt: [-0.65, 0.4, 3.6], speeds: [-0.24, 0.16, -0.32], opacity: 0.48, primary: false },
      { radius: 2.32, tube: 0.022, arc: Math.PI * 0.95, tilt: [1.05, -0.35, 0.8], speeds: [0.14, -0.28, 0.2], opacity: 0.66, primary: false },
      { radius: 2.78, tube: 0.014, arc: Math.PI * 1.35, tilt: [-0.2, 0.85, 0.2], speeds: [-0.09, 0.22, -0.14], opacity: 0.45, primary: true },
    ];

    for (const cfg of arcConfigs) {
      const geo = new THREE.TorusGeometry(cfg.radius, cfg.tube, 12, 96, cfg.arc);
      const mat = new THREE.MeshBasicMaterial({
        color: cfg.primary ? this.currentPrimary.clone() : this.currentSecondary.clone(),
        transparent: true,
        opacity: cfg.opacity,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.rotation.set(cfg.tilt[0], cfg.tilt[1], cfg.tilt[2]);
      this.ringsGroup.add(mesh);

      this.shieldRings.push({
        mesh,
        material: mat,
        speedX: cfg.speeds[0],
        speedY: cfg.speeds[1],
        speedZ: cfg.speeds[2],
        baseOpacity: cfg.opacity,
      });
    }

    // Crisp equatorial flat ring segments
    const ringGeo1 = new THREE.RingGeometry(2.42, 2.45, 72, 1, 0, Math.PI * 0.72);
    const ringMat1 = new THREE.MeshBasicMaterial({
      color: this.currentPrimary.clone(),
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.5,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const ringMesh1 = new THREE.Mesh(ringGeo1, ringMat1);
    ringMesh1.rotation.set(Math.PI * 0.42, 0.15, 0);
    this.ringsGroup.add(ringMesh1);
    this.shieldRings.push({
      mesh: ringMesh1,
      material: ringMat1,
      speedX: 0.05,
      speedY: -0.19,
      speedZ: 0.28,
      baseOpacity: 0.5,
    });

    const ringGeo2 = new THREE.RingGeometry(2.42, 2.45, 72, 1, Math.PI, Math.PI * 0.72);
    const ringMat2 = ringMat1.clone();
    const ringMesh2 = new THREE.Mesh(ringGeo2, ringMat2);
    ringMesh2.rotation.set(Math.PI * 0.42, 0.15, 0);
    this.ringsGroup.add(ringMesh2);
    this.shieldRings.push({
      mesh: ringMesh2,
      material: ringMat2,
      speedX: 0.05,
      speedY: -0.19,
      speedZ: 0.28,
      baseOpacity: 0.5,
    });
  }

  private buildDegreeDial(): { dial: THREE.InstancedMesh; material: THREE.MeshBasicMaterial } {
    const count = 72;
    const tickGeo = new THREE.BoxGeometry(0.018, 0.11, 0.018);
    const tickMat = new THREE.MeshBasicMaterial({
      color: this.currentPrimary.clone(),
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    const dial = new THREE.InstancedMesh(tickGeo, tickMat, count);
    const dummy = new THREE.Object3D();
    const radius = 2.58;

    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2;
      const isMajor = i % 6 === 0;
      dummy.position.set(Math.cos(angle) * radius, Math.sin(angle) * radius, 0);
      dummy.rotation.set(0, 0, angle + Math.PI / 2);
      dummy.scale.set(isMajor ? 1.45 : 0.85, isMajor ? 1.85 : 0.9, 1);
      dummy.updateMatrix();
      dial.setMatrixAt(i, dummy.matrix);
    }
    dial.instanceMatrix.needsUpdate = true;
    dial.rotation.x = 0.28;
    dial.rotation.y = -0.18;

    return { dial, material: tickMat };
  }

  private buildParticleCloud(count: number): {
    points: THREE.Points;
    material: THREE.PointsMaterial;
    basePositions: Float32Array;
  } {
    const positions = new Float32Array(count * 3);
    const basePositions = new Float32Array(count * 3);

    for (let i = 0; i < count; i++) {
      const r = 1.65 + Math.random() * 2.95;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);

      const x = r * Math.sin(phi) * Math.cos(theta);
      const y = r * Math.sin(phi) * Math.sin(theta);
      const z = r * Math.cos(phi);

      positions[i * 3] = x;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = z;

      basePositions[i * 3] = x;
      basePositions[i * 3 + 1] = y;
      basePositions[i * 3 + 2] = z;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));

    const material = new THREE.PointsMaterial({
      color: this.currentPrimary.clone(),
      size: 0.032,
      transparent: true,
      opacity: 0.65,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    const points = new THREE.Points(geo, material);
    return { points, material, basePositions };
  }

  public setMode(mode: BrainMode): void {
    this.mode = mode;
    this.updateTargetColors();
  }

  public triggerExecutePulse(durationMs = 1400): void {
    this.executePulseEnd = performance.now() + durationMs;
    this.updateTargetColors();
  }

  public triggerOpticalScan(durationMs = 1700): void {
    this.scanEndTime = performance.now() + durationMs;
    this.executePulseEnd = Math.max(this.executePulseEnd, this.scanEndTime);
    this.scanRing.visible = true;
    this.updateTargetColors();
  }

  public setBootStage(stage: BootStage): void {
    if (stage === "idle") {
      this.bootCoreTarget = 0;
      this.bootRingsTarget = 0;
    } else if (stage === "core") {
      this.bootCoreTarget = 1;
      this.bootRingsTarget = 0;
    } else {
      this.bootCoreTarget = 1;
      this.bootRingsTarget = 1;
    }
  }

  public hitTestCore(clientX: number, clientY: number): boolean {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObject(this.hitSphere, false);
    return hits.length > 0;
  }

  private updateTargetColors(): void {
    const isExecuting = performance.now() < this.executePulseEnd;
    if (this.mode === "CLOUD_UPLINK" || isExecuting) {
      this.targetPrimary.copy(AMBER_PRIMARY);
      this.targetSecondary.copy(AMBER_SECONDARY);
    } else {
      this.targetPrimary.copy(CYAN_PRIMARY);
      this.targetSecondary.copy(BLUE_SECONDARY);
    }
  }

  public update(acoustic: AcousticMetrics): void {
    const dt = Math.min(this.clock.getDelta(), 0.05);
    const elapsed = this.clock.elapsedTime;
    const now = performance.now();
    const isExecuting = now < this.executePulseEnd;

    if (!isExecuting && this.mode === "LOCAL_CORE") {
      this.targetPrimary.copy(CYAN_PRIMARY);
      this.targetSecondary.copy(BLUE_SECONDARY);
    }

    // Smooth color morphing
    const colorLerp = 1 - Math.exp(-dt * 4.5);
    this.currentPrimary.lerp(this.targetPrimary, colorLerp);
    this.currentSecondary.lerp(this.targetSecondary, colorLerp);

    // Boot scale easing
    const bootLerp = 1 - Math.exp(-dt * 7.5);
    this.bootCoreScale += (this.bootCoreTarget - this.bootCoreScale) * bootLerp;
    this.bootRingsScale += (this.bootRingsTarget - this.bootRingsScale) * bootLerp;

    this.acousticSphere.scale.setScalar(Math.max(0.01, this.bootCoreScale));
    this.ringsGroup.scale.setScalar(Math.max(0.01, this.bootRingsScale));

    // Optical scanline sweep animation
    const isScanning = now < this.scanEndTime;
    if (isScanning) {
      const progress = 1 - (this.scanEndTime - now) / 1700;
      const sweepY = Math.sin(progress * Math.PI * 2) * 2.35;
      this.scanRing.visible = true;
      this.scanRing.position.y = sweepY;
      this.scanRingMaterial.color.copy(CYAN_PRIMARY).lerp(AMBER_PRIMARY, Math.min(1, progress * 1.4));
      this.scanRingMaterial.opacity = 0.92 * Math.sin(progress * Math.PI);
      const aperture = Math.max(0.01, this.bootCoreScale * (0.9 + 0.08 * Math.cos(progress * Math.PI * 2)));
      this.acousticSphere.scale.setScalar(aperture);
    } else {
      this.scanRing.visible = false;
      this.scanRingMaterial.opacity = 0;
    }

    // Update acoustic shader uniforms
    this.acousticUniforms.uTime.value = elapsed;
    this.acousticUniforms.uBass.value = acoustic.bass;
    this.acousticUniforms.uMid.value = acoustic.mid;
    this.acousticUniforms.uTreble.value = acoustic.treble;
    this.acousticUniforms.uAmplitude.value = acoustic.overallAmplitude;
    this.acousticUniforms.uPulse.value = isExecuting
      ? Math.max(0, (this.executePulseEnd - now) / 1400)
      : 0;
    this.acousticUniforms.uPrimaryColor.value.copy(this.currentPrimary);
    this.acousticUniforms.uSecondaryColor.value.copy(this.currentSecondary);
    this.acousticUniforms.uCoreOpacity.value = this.bootCoreScale;

    this.innerGlowMaterial.color.copy(this.currentPrimary);
    this.innerGlowMaterial.opacity =
      (0.1 + acoustic.overallAmplitude * 0.22) * this.bootCoreScale;
    this.innerGlowMesh.scale.setScalar(1 + acoustic.bass * 0.24);

    // Rotate core slowly
    const speedMultiplier = isExecuting ? 3.2 : 1 + acoustic.overallAmplitude * 0.7;
    this.acousticSphere.rotation.y += dt * 0.25 * speedMultiplier;
    this.acousticSphere.rotation.x += dt * 0.11 * speedMultiplier;

    // Update shield rings
    for (let i = 0; i < this.shieldRings.length; i++) {
      const ring = this.shieldRings[i];
      ring.mesh.rotation.x += dt * ring.speedX * speedMultiplier;
      ring.mesh.rotation.y += dt * ring.speedY * speedMultiplier;
      ring.mesh.rotation.z += dt * ring.speedZ * speedMultiplier;

      const targetColor = i % 2 === 0 ? this.currentPrimary : this.currentSecondary;
      ring.material.color.copy(targetColor);
      ring.material.opacity =
        ring.baseOpacity * (0.75 + acoustic.mid * 0.45) * this.bootRingsScale;
    }

    // Rotate 72-tick precision dial
    this.degreeDial.rotation.z -= dt * 0.16 * speedMultiplier;
    this.degreeDialMaterial.color.copy(this.currentPrimary);
    this.degreeDialMaterial.opacity = 0.68 * this.bootRingsScale;

    // Drift ambient particle cloud
    this.particleCloud.rotation.y += dt * 0.045 * speedMultiplier;
    this.particleCloud.rotation.x += dt * 0.018;
    this.particleMaterial.color.copy(this.currentPrimary);
    this.particleMaterial.opacity = (0.45 + acoustic.treble * 0.35) * this.bootRingsScale;

    const posAttr = this.particleCloud.geometry.getAttribute(
      "position"
    ) as THREE.BufferAttribute;
    const arr = posAttr.array as Float32Array;
    const expansion = 1 + acoustic.overallAmplitude * 0.08;
    for (let i = 0; i < arr.length; i += 3) {
      arr[i] = this.particleBasePositions[i] * expansion;
      arr[i + 1] =
        this.particleBasePositions[i + 1] * expansion +
        Math.sin(elapsed * 0.9 + i) * 0.025;
      arr[i + 2] = this.particleBasePositions[i + 2] * expansion;
    }
    posAttr.needsUpdate = true;

    // Mouse-driven parallax tilt
    const parallaxLerp = 1 - Math.exp(-dt * 5.0);
    this.smoothPointerX += (this.pointerX - this.smoothPointerX) * parallaxLerp;
    this.smoothPointerY += (this.pointerY - this.smoothPointerY) * parallaxLerp;

    this.camera.position.x = this.smoothPointerX * 0.85;
    this.camera.position.y = -this.smoothPointerY * 0.55;
    this.camera.lookAt(0, 0, 0);

    this.rootGroup.rotation.y = this.smoothPointerX * 0.14;
    this.rootGroup.rotation.x = this.smoothPointerY * 0.1;

    this.composer.render();
  }

  public start(getAcoustic: () => AcousticMetrics): void {
    const loop = () => {
      this.rafId = requestAnimationFrame(loop);
      this.update(getAcoustic());
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private handlePointerMove = (e: PointerEvent): void => {
    const w = window.innerWidth || 1;
    const h = window.innerHeight || 1;
    this.pointerX = (e.clientX / w) * 2 - 1;
    this.pointerY = (e.clientY / h) * 2 - 1;
  };

  private handleResize = (): void => {
    const width = this.container.clientWidth || window.innerWidth;
    const height = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.composer.setSize(width, height);
    this.bloomPass.setSize(width, height);
  };

  public dispose(): void {
    cancelAnimationFrame(this.rafId);
    window.removeEventListener("resize", this.handleResize);
    window.removeEventListener("pointermove", this.handlePointerMove);
    this.composer.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
