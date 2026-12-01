import * as THREE from 'three';

export interface CarVisuals {
  root: THREE.Group;
  frontLeftPivot: THREE.Group;
  frontRightPivot: THREE.Group;
  wheels: THREE.Mesh[];
  setLivery: (primaryHex: string, secondaryHex: string) => void;
  updatePose: (
    x: number,
    y: number,
    z: number,
    yaw: number,
    pitch: number,
    steerAngle: number,
    wheelSpinAngle: number
  ) => void;
}

export function buildCarVisuals(primaryHex: string, secondaryHex: string): CarVisuals {
  const root = new THREE.Group();
  root.rotation.order = 'YXZ';

  const primaryMat = new THREE.MeshLambertMaterial({ color: primaryHex });
  const secondaryMat = new THREE.MeshLambertMaterial({ color: secondaryHex });
  const carbonMat = new THREE.MeshLambertMaterial({ color: 0x161920 });
  const tireMat = new THREE.MeshLambertMaterial({ color: 0x121316 });
  const rimMat = new THREE.MeshLambertMaterial({ color: 0x94a3b8 });
  const helmetMat = new THREE.MeshLambertMaterial({ color: 0xfacc15 });

  // Main monocoque body (aligned with +Z forward)
  const chassis = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.44, 3.3), primaryMat);
  chassis.position.set(0, 0.42, 0.05);
  root.add(chassis);

  // Tapered nose cone (+Z)
  const nose = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.28, 1.45), primaryMat);
  nose.position.set(0, 0.34, 2.15);
  nose.rotation.x = 0.09;
  root.add(nose);

  // Front wing + endplates
  const frontWing = new THREE.Mesh(new THREE.BoxGeometry(2.05, 0.09, 0.56), secondaryMat);
  frontWing.position.set(0, 0.16, 2.75);
  root.add(frontWing);

  const endplateGeo = new THREE.BoxGeometry(0.08, 0.32, 0.62);
  const fEndL = new THREE.Mesh(endplateGeo, primaryMat);
  fEndL.position.set(1.02, 0.26, 2.75);
  const fEndR = new THREE.Mesh(endplateGeo, primaryMat);
  fEndR.position.set(-1.02, 0.26, 2.75);
  root.add(fEndL, fEndR);

  // Sidepods
  const sidepodGeo = new THREE.BoxGeometry(0.45, 0.36, 1.85);
  const podL = new THREE.Mesh(sidepodGeo, primaryMat);
  podL.position.set(0.68, 0.38, -0.15);
  const podR = new THREE.Mesh(sidepodGeo, primaryMat);
  podR.position.set(-0.68, 0.38, -0.15);
  root.add(podL, podR);

  // Floor plank
  const floor = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.06, 3.2), carbonMat);
  floor.position.set(0, 0.16, -0.15);
  root.add(floor);

  // Engine cover & shark fin
  const engineCover = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.42, 1.55), secondaryMat);
  engineCover.position.set(0, 0.72, -0.85);
  root.add(engineCover);

  // Airbox / T-cam pod
  const tcamStem = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.26, 0.24), carbonMat);
  tcamStem.position.set(0, 1.08, -0.25);
  const tcamBar = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.08, 0.16), primaryMat);
  tcamBar.position.set(0, 1.22, -0.25);
  root.add(tcamStem, tcamBar);

  // Driver helmet & Halo
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.2, 8, 8), helmetMat);
  helmet.position.set(0, 0.76, 0.15);
  const halo = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.07, 0.72), carbonMat);
  halo.position.set(0, 0.87, 0.32);
  root.add(helmet, halo);

  // Rear wing
  const rearWingTop = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.14, 0.48), secondaryMat);
  rearWingTop.position.set(0, 0.98, -2.15);
  const rEndGeo = new THREE.BoxGeometry(0.07, 0.68, 0.56);
  const rEndL = new THREE.Mesh(rEndGeo, primaryMat);
  rEndL.position.set(0.75, 0.72, -2.15);
  const rEndR = new THREE.Mesh(rEndGeo, primaryMat);
  rEndR.position.set(-0.75, 0.72, -2.15);
  root.add(rearWingTop, rEndL, rEndR);

  // Wheels (Cylinder rotated around Z so axis is X)
  const makeWheel = (radius: number, width: number): THREE.Mesh => {
    const wheelGeo = new THREE.CylinderGeometry(radius, radius, width, 14);
    wheelGeo.rotateZ(Math.PI / 2);
    const wheel = new THREE.Mesh(wheelGeo, tireMat);
    const rimGeo = new THREE.CylinderGeometry(radius * 0.55, radius * 0.55, width + 0.02, 10);
    rimGeo.rotateZ(Math.PI / 2);
    const rim = new THREE.Mesh(rimGeo, rimMat);
    wheel.add(rim);
    return wheel;
  };

  const wheels: THREE.Mesh[] = [];

  const frontLeftPivot = new THREE.Group();
  frontLeftPivot.position.set(0.95, 0.34, 1.65);
  const flWheel = makeWheel(0.34, 0.34);
  frontLeftPivot.add(flWheel);
  root.add(frontLeftPivot);
  wheels.push(flWheel);

  const frontRightPivot = new THREE.Group();
  frontRightPivot.position.set(-0.95, 0.34, 1.65);
  const frWheel = makeWheel(0.34, 0.34);
  frontRightPivot.add(frWheel);
  root.add(frontRightPivot);
  wheels.push(frWheel);

  const rlWheel = makeWheel(0.36, 0.42);
  rlWheel.position.set(0.98, 0.36, -1.55);
  const rrWheel = makeWheel(0.36, 0.42);
  rrWheel.position.set(-0.98, 0.36, -1.55);
  root.add(rlWheel, rrWheel);
  wheels.push(rlWheel, rrWheel);

  return {
    root,
    frontLeftPivot,
    frontRightPivot,
    wheels,
    setLivery: (nextPrimaryHex, nextSecondaryHex) => {
      primaryMat.color.set(nextPrimaryHex);
      secondaryMat.color.set(nextSecondaryHex);
    },
    updatePose: (x, y, z, yaw, pitch, steerAngle, wheelSpinAngle) => {
      root.position.set(x, y, z);
      root.rotation.y = yaw;
      root.rotation.x = -pitch;

      // Positive steer = turn right = negative yaw around Y
      frontLeftPivot.rotation.y = -steerAngle;
      frontRightPivot.rotation.y = -steerAngle;

      for (const w of wheels) {
        w.rotation.x = wheelSpinAngle;
      }
    },
  };
}
