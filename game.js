
  (() => {
    "use strict";

    function showError(msg) {
      const b = document.getElementById("error-box");
      b.style.display = "block";
      b.textContent = "WebGL2 Error:\n" + msg;
    }

    const canvas = document.getElementById("gl");
    const fxCanvas = document.getElementById("fx");
    const fx = fxCanvas.getContext("2d");
    const mmCanvas = document.getElementById("minimap");
    const mm = mmCanvas.getContext("2d");

    // Draw crisp radial speedometer ticks once
    {
      const tg = document.getElementById("dial-ticks");
      for (let i = 0; i <= 14; i++) {
        const a = (135 + (i / 14) * 270) * Math.PI / 180;
        const r1 = i % 2 === 0 ? 41 : 43.5;
        const r2 = 46;
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        line.setAttribute("x1", (60 + Math.cos(a) * r1).toFixed(1));
        line.setAttribute("y1", (60 + Math.sin(a) * r1).toFixed(1));
        line.setAttribute("x2", (60 + Math.cos(a) * r2).toFixed(1));
        line.setAttribute("y2", (60 + Math.sin(a) * r2).toFixed(1));
        if (i >= 12) line.setAttribute("stroke", "rgba(255,70,50,0.85)");
        tg.appendChild(line);
      }
    }

    const gl = canvas.getContext("webgl2", {
      antialias: false, // Post-process FBO handles smooth shading + crisp bloom
      alpha: false,
      depth: true,
      stencil: false,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false
    });
    if (!gl) { showError("WebGL2 не поддерживается этим браузером."); return; }

    // Check HDR float render target support (graceful fallback to scaled RGBA8)
    const extColorFloat = gl.getExtension("EXT_color_buffer_float");
    const extColorHalf = gl.getExtension("EXT_color_buffer_half_float");
    const extLinearFloat = gl.getExtension("OES_texture_float_linear");
    const USE_HDR_FBO = !!(extColorFloat || extColorHalf);
    const HDR_INTERNAL = extColorHalf ? gl.RGBA16F : (extColorFloat ? gl.RGBA16F : gl.RGBA8);
    const HDR_TYPE = USE_HDR_FBO ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    const HDR_SCALE = USE_HDR_FBO ? 1.0 : 0.25; // Pack HDR 0..4 into 0..1 when using RGBA8

    // ==================== MATH ====================
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const lerp = (a, b, t) => a + (b - a) * t;
    const smoothstep = (e0, e1, x) => {
      const t = clamp((x - e0) / (e1 - e0), 0, 1);
      return t * t * (3 - 2 * t);
    };

    const mat4 = {
      id() { const o = new Float32Array(16); o[0]=o[5]=o[10]=o[15]=1; return o; },
      mul(a, b) {
        const o = new Float32Array(16);
        for (let i=0; i<4; i++) {
          const b0=b[i*4], b1=b[i*4+1], b2=b[i*4+2], b3=b[i*4+3];
          o[i*4]   = b0*a[0]+b1*a[4]+b2*a[8]+b3*a[12];
          o[i*4+1] = b0*a[1]+b1*a[5]+b2*a[9]+b3*a[13];
          o[i*4+2] = b0*a[2]+b1*a[6]+b2*a[10]+b3*a[14];
          o[i*4+3] = b0*a[3]+b1*a[7]+b2*a[11]+b3*a[15];
        }
        return o;
      },
      persp(fovy, asp, n, f) {
        const k = 1/Math.tan(fovy*0.5), nf = 1/(n-f), o = new Float32Array(16);
        o[0]=k/asp; o[5]=k; o[10]=(f+n)*nf; o[11]=-1; o[14]=2*f*n*nf; return o;
      },
      lookAt(e, t, u) {
        let zx=e[0]-t[0], zy=e[1]-t[1], zz=e[2]-t[2]; let l=Math.hypot(zx,zy,zz)||1; zx/=l;zy/=l;zz/=l;
        let xx=u[1]*zz-u[2]*zy, xy=u[2]*zx-u[0]*zz, xz=u[0]*zy-u[1]*zx; l=Math.hypot(xx,xy,xz)||1; xx/=l;xy/=l;xz/=l;
        const yx=zy*xz-zz*xy, yy=zz*xx-zx*xz, yz=zx*xy-zy*xx;
        const o=new Float32Array(16);
        o[0]=xx;o[1]=yx;o[2]=zx;o[4]=xy;o[5]=yy;o[6]=zy;o[8]=xz;o[9]=yz;o[10]=zz;
        o[12]=-(xx*e[0]+xy*e[1]+xz*e[2]); o[13]=-(yx*e[0]+yy*e[1]+yz*e[2]); o[14]=-(zx*e[0]+zy*e[1]+zz*e[2]); o[15]=1;
        return o;
      },
      tr(x,y,z){const o=mat4.id();o[12]=x;o[13]=y;o[14]=z;return o;},
      sc(x,y,z){const o=mat4.id();o[0]=x;o[5]=y;o[10]=z;return o;},
      rx(a){const c=Math.cos(a),s=Math.sin(a),o=mat4.id();o[5]=c;o[6]=s;o[9]=-s;o[10]=c;return o;},
      ry(a){const c=Math.cos(a),s=Math.sin(a),o=mat4.id();o[0]=c;o[2]=-s;o[8]=s;o[10]=c;return o;},
      rz(a){const c=Math.cos(a),s=Math.sin(a),o=mat4.id();o[0]=c;o[1]=s;o[4]=-s;o[5]=c;return o;}
    };

    function invertMat4(m) {
      const inv = new Float32Array(16);
      inv[0]=m[5]*m[10]*m[15]-m[5]*m[11]*m[14]-m[9]*m[6]*m[15]+m[9]*m[7]*m[14]+m[13]*m[6]*m[11]-m[13]*m[7]*m[10];
      inv[4]=-m[4]*m[10]*m[15]+m[4]*m[11]*m[14]+m[8]*m[6]*m[15]-m[8]*m[7]*m[14]-m[12]*m[6]*m[11]+m[12]*m[7]*m[10];
      inv[8]=m[4]*m[9]*m[15]-m[4]*m[11]*m[13]-m[8]*m[5]*m[15]+m[8]*m[7]*m[13]+m[12]*m[5]*m[11]-m[12]*m[7]*m[9];
      inv[12]=-m[4]*m[9]*m[14]+m[4]*m[10]*m[13]+m[8]*m[5]*m[14]-m[8]*m[6]*m[13]-m[12]*m[5]*m[10]+m[12]*m[6]*m[9];
      inv[1]=-m[1]*m[10]*m[15]+m[1]*m[11]*m[14]+m[9]*m[2]*m[15]-m[9]*m[3]*m[14]-m[13]*m[2]*m[11]+m[13]*m[3]*m[10];
      inv[5]=m[0]*m[10]*m[15]-m[0]*m[11]*m[14]-m[8]*m[2]*m[15]+m[8]*m[3]*m[14]+m[12]*m[2]*m[11]-m[12]*m[3]*m[10];
      inv[9]=-m[0]*m[9]*m[15]+m[0]*m[11]*m[13]+m[8]*m[1]*m[15]-m[8]*m[3]*m[13]-m[12]*m[1]*m[11]+m[12]*m[3]*m[9];
      inv[13]=m[0]*m[9]*m[14]-m[0]*m[10]*m[13]-m[8]*m[1]*m[14]+m[8]*m[2]*m[13]+m[12]*m[1]*m[10]-m[12]*m[2]*m[9];
      inv[2]=m[1]*m[6]*m[15]-m[1]*m[7]*m[14]-m[5]*m[2]*m[15]+m[5]*m[3]*m[14]+m[13]*m[2]*m[7]-m[13]*m[3]*m[6];
      inv[6]=-m[0]*m[6]*m[15]+m[0]*m[7]*m[14]+m[4]*m[2]*m[15]-m[4]*m[3]*m[14]-m[12]*m[2]*m[7]+m[12]*m[3]*m[6];
      inv[10]=m[0]*m[5]*m[15]-m[0]*m[7]*m[13]-m[4]*m[1]*m[15]+m[4]*m[3]*m[13]+m[12]*m[1]*m[7]-m[12]*m[3]*m[5];
      inv[14]=-m[0]*m[5]*m[14]+m[0]*m[6]*m[13]+m[4]*m[1]*m[14]-m[4]*m[2]*m[13]-m[12]*m[1]*m[6]+m[12]*m[2]*m[5];
      inv[3]=-m[1]*m[6]*m[11]+m[1]*m[7]*m[10]+m[5]*m[2]*m[11]-m[5]*m[3]*m[10]-m[9]*m[2]*m[7]+m[9]*m[3]*m[6];
      inv[7]=m[0]*m[6]*m[11]-m[0]*m[7]*m[10]-m[4]*m[2]*m[11]+m[4]*m[3]*m[10]+m[8]*m[2]*m[7]-m[8]*m[3]*m[6];
      inv[11]=-m[0]*m[5]*m[11]+m[0]*m[7]*m[9]+m[4]*m[1]*m[11]-m[4]*m[3]*m[9]-m[8]*m[1]*m[7]+m[8]*m[3]*m[5];
      inv[15]=m[0]*m[5]*m[10]-m[0]*m[6]*m[9]-m[4]*m[1]*m[10]+m[4]*m[2]*m[9]+m[8]*m[1]*m[6]-m[8]*m[2]*m[5];
      let det=m[0]*inv[0]+m[1]*inv[4]+m[2]*inv[8]+m[3]*inv[12];
      if (!det) return mat4.id(); det = 1/det;
      for (let i=0;i<16;i++) inv[i]*=det; return inv;
    }

    function projectToScreen(wx, wy, wz, vp) {
      const cx=vp[0]*wx+vp[4]*wy+vp[8]*wz+vp[12];
      const cy=vp[1]*wx+vp[5]*wy+vp[9]*wz+vp[13];
      const cz=vp[2]*wx+vp[6]*wy+vp[10]*wz+vp[14];
      const cw=vp[3]*wx+vp[7]*wy+vp[11]*wz+vp[15];
      if (cw <= 0.1) return null;
      return { x: (cx/cw)*0.5+0.5, y: (cy/cw)*0.5+0.5, z: cz/cw, w: cw };
    }

    // Shared winding alpine pass curve (CPU & GPU match exactly!)
    function roadCurveCPU(relZ, roadZ, cA, cB, hA) {
      const z = Math.max(0, -relZ);
      const s1 = Math.sin((roadZ + z * 0.42) * 0.0085);
      const s2 = Math.sin((roadZ + z * 0.25) * 0.0038 + 1.3);
      const x = (s1 * cA + s2 * cB) * (z * z * 0.00072);
      const y = (Math.sin((roadZ + z * 0.35) * 0.0062 + 0.4) * hA + Math.cos((roadZ + z * 0.2) * 0.0029) * hA * 0.5) * (z * z * 0.00024);
      return [x, y];
    }

    // ==================== SHADERS ====================
    const CURVE_GLSL = `
      vec2 roadCurve(float relZ) {
        float z = max(0.0, -relZ);
        float s1 = sin((uRoadZ + z * 0.42) * 0.0085);
        float s2 = sin((uRoadZ + z * 0.25) * 0.0038 + 1.3);
        float x = (s1 * uCurveA + s2 * uCurveB) * (z * z * 0.00072);
        float y = (sin((uRoadZ + z * 0.35) * 0.0062 + 0.4) * uHillA + cos((uRoadZ + z * 0.20) * 0.0029) * uHillA * 0.5) * (z * z * 0.00024);
        return vec2(x, y);
      }
    `;

    const MAIN_VERT = `#version 300 es
    precision highp float;
    layout(location=0) in vec3 aPos;
    layout(location=1) in vec3 aNormal;
    layout(location=2) in vec2 aUv;
    layout(location=3) in vec4 aColor;
    layout(location=4) in float aMat;

    uniform mat4 uProj, uView, uModel;
    uniform float uUseCurve, uRoadZ, uCurveA, uCurveB, uHillA, uTime, uWind;

    out vec3 vWorldPos, vLocalPos, vNormal;
    out vec2 vUv;
    out vec4 vColor;
    out float vMat, vDist, vRelZ;

    ${CURVE_GLSL}

    void main() {
      vec3 lp = aPos;
      // Gentle breeze sway on foliage cards (mat 10)
      if (aMat > 9.5 && aMat < 10.5) {
        float h = clamp((lp.y - 1.5) * 0.14, 0.0, 1.4);
        lp.x += sin(uTime * 1.35 + lp.y * 0.65 + uModel[3][2] * 0.31) * 0.16 * h * uWind;
        lp.z += cos(uTime * 1.05 + lp.x * 0.55 + uModel[3][0] * 0.47) * 0.11 * h * uWind;
      }

      vec4 wp = uModel * vec4(lp, 1.0);
      vec3 wn = normalize(mat3(uModel) * aNormal);
      vLocalPos = aPos;
      vRelZ = wp.z;

      if (uUseCurve > 0.5) {
        vec2 c = roadCurve(wp.z);
        wp.x += c.x;
        wp.y += c.y;
      }

      vWorldPos = wp.xyz;
      vNormal = wn;
      vUv = aUv;
      vColor = aColor;
      vMat = aMat;

      vec4 vp = uView * wp;
      vDist = length(vp.xyz);
      gl_Position = uProj * vp;
    }`;

    const MAIN_FRAG = `#version 300 es
    precision highp float;
    // Защита от NaN (чёрные пятна) на мобильных GPU: основание степени всегда положительное
    float spow(float x, float y) { return pow(max(x, 1e-5), y); }

    in vec3 vWorldPos, vLocalPos, vNormal;
    in vec2 vUv;
    in vec4 vColor;
    in float vMat, vDist, vRelZ;

    uniform vec3 uCamPos, uSunDir, uSunColor, uSkyZenith, uSkyHorizon, uFogColor, uGroundBounce;
    uniform vec3 uCarPaint, uCarPos;
    uniform float uLights, uClipMin, uClipMax;
    uniform float uFogDensity, uTime, uRoadZ, uIsNight, uWetness, uRain, uBrake, uBoost, uEmissive, uHdrScale;
    uniform vec3 uTrafficPos[4];
    uniform float uTrafficDir[4];
    uniform sampler2D uRoadTex, uRoadNormTex, uRockTex, uFoliageTex, uSignTex, uPlateTex, uBarkTex;

    out vec4 outColor;

    float hash21(vec2 p) { p = fract(p * vec2(127.1, 311.7)); p += dot(p, p + 34.23); return fract(p.x * p.y); }
    float noise2(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
                 mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x), f.y);
    }
    float fbm(vec2 p) {
      float s = 0.0, a = 0.5;
      for (int i = 0; i < 3; i++) { s += a * noise2(p); p *= 2.07; a *= 0.5; }
      return s;
    }

    // Rich procedural HDR forest-corridor environment map for paint, glass, puddles & chrome
    vec3 sampleEnv(vec3 dir, float rough, float worldScroll) {
      vec3 d = normalize(dir);
      float up = clamp(d.y, -1.0, 1.0);
      vec3 L = normalize(uSunDir);

      // Sky gradient + warm atmospheric horizon glow
      vec3 sky = mix(uSkyHorizon, uSkyZenith, spow(max(up, 0.0), mix(0.42, 0.88, rough)));
      sky = mix(sky, uFogColor * 1.15, exp(-abs(up) * 7.5) * 0.55);

      // Mie halo & blazing sun disk
      float sd = max(dot(d, L), 1e-5);
      sky += uSunColor * (spow(sd, mix(360.0, 22.0, rough)) * mix(4.2, 0.45, rough)
                        + spow(sd, mix(24.0, 5.0, rough)) * 0.65
                        + spow(sd, 3.5) * 0.22);

      // Soft clouds (lightweight single-octave noise for fast mobile & WebGL2 FPS)
      if (up > 0.04) {
        vec2 cuv = d.xz / (up + 0.24) * 1.15 + vec2(uTime * 0.004, 0.0);
        float c = noise2(cuv) * 0.65 + noise2(cuv * 2.1) * 0.35;
        vec3 cloudCol = mix(uSkyHorizon * 1.08, uSunColor * 1.35, spow(sd, 2.2) * 0.65);
        sky = mix(sky, cloudCol, smoothstep(0.45, 0.82, c) * smoothstep(0.04, 0.28, up) * 0.36 * (1.0 - rough * 0.4));
      }

      // Layered alpine mountains around horizon
      float ang = atan(d.x, d.z);
      float peak = (sin(ang * 4.5 + 0.8) * 0.5 + sin(ang * 10.2) * 0.25) * 0.065 + 0.055;
      float mMask = smoothstep(peak + 0.02, peak - 0.015, up);
      sky = mix(sky, mix(uFogColor * 0.72, vec3(0.09, 0.13, 0.11), 0.55), mMask * 0.78);

      // Arching dark emerald-olive alpine forest walls reflecting on sides & scrolling canopy overhead!
      float zShift = worldScroll * 0.18;
      float corridor = smoothstep(0.14, 0.58, abs(d.x)) * smoothstep(-0.08, 0.65, up);
      float canopyOver = smoothstep(0.28, 0.82, up) * (1.0 - smoothstep(0.0, 0.24, abs(d.x)) * smoothstep(0.0, 0.5, max(0.0, -d.z)));
      float leafPattern = noise2(vec2(d.x * 5.8, d.z * 4.6 - zShift * 0.85)) * 0.68 + 0.32 * sin(d.x * 11.0 + d.z * 7.5 - zShift * 1.4);
      float treeTrunk = smoothstep(0.32, 0.62, sin(d.z * 11.0 - zShift * 2.1 + d.x * 3.0));
      float sunlitGap = smoothstep(0.44, 0.78, leafPattern) * spow(sd, 0.9);
      vec3 foliageDark = mix(vec3(0.028, 0.050, 0.032), vec3(0.065, 0.098, 0.058), treeTrunk * 0.55);
      vec3 foliageLit = mix(vec3(0.20, 0.28, 0.12), uSunColor * 0.58, 0.45);
      vec3 canopy = mix(foliageDark, foliageLit, sunlitGap);
      float forestMix = clamp(corridor * 0.82 + canopyOver * 0.42 * (1.0 - sunlitGap * 0.8), 0.0, 0.92);
      forestMix *= mix(1.0, 0.4, uIsNight);
      sky = mix(sky, canopy, forestMix * (1.0 - rough * 0.32));

      if (up > 0.12) {
        float wz = d.z * (5.0 / up) - worldScroll;
        float lamp = smoothstep(0.86, 1.0, cos(wz * 0.2244)) * smoothstep(0.12, 0.3, abs(d.x)) * (1.0 - smoothstep(0.45, 0.7, abs(d.x)));
        float gantry = smoothstep(0.985, 1.0, cos(wz * 0.0698));
        sky += mix(vec3(0.75, 0.8, 0.85), vec3(2.2, 1.6, 0.85), uIsNight) * lamp * (1.0 - rough) * 0.8;
        sky *= 1.0 - gantry * 0.45 * (1.0 - rough);
      }

      if (up < 0.0) {
        vec3 grd = mix(uGroundBounce * 0.65, uSkyHorizon * 0.22, exp(up * 5.0));
        // Subtle red ground glow if reflecting from near the rear of car
        return grd;
      }
      return sky;
    }

    // Soft rounded-box contact shadow directly beneath the car & each wheel
    float softBoxAO(vec2 p, vec2 c, vec2 h, float falloff) {
      vec2 d = max(abs(p - c) - h, 0.0);
      return 1.0 - smoothstep(0.0, falloff, length(d));
    }

    // GGX specular helper
    float ggx(float NdotH, float rough) {
      float a = rough * rough;
      float a2 = a * a;
      float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
      return a2 / max(3.14159265 * denom * denom, 0.0005);
    }

    void main() {
      if (vWorldPos.z < uClipMin || vWorldPos.z > uClipMax) discard;
      vec3 N = normalize(vNormal);
      vec3 V = normalize(uCamPos - vWorldPos);
      vec3 L = normalize(uSunDir);
      vec3 H = normalize(L + V);
      float NdotV = max(dot(N, V), 0.001);
      float NdotL = max(dot(N, L), 0.0);
      float NdotH = max(dot(N, H), 0.0);
      vec3 R = reflect(-V, N);
      vec3 col = vColor.rgb;
      float mat = vMat;
      float alpha = 1.0;

      // ---- 0: Metallic Automotive Clearcoat Paint (Passo Sera satin-gloss olive-grey metallic) ----
      if (mat < 0.5) {
        vec3 base = (vColor.a > 0.98) ? uCarPaint : vColor.rgb;
        // Micro metallic aluminum flake sparkle
        float flake = (hash21(floor(vLocalPos.xz * 220.0 + vLocalPos.y * 220.0)) - 0.5) * 0.055;
        float fresBase = 0.05 + 0.95 * spow(1.0 - NdotV, 4.4);
        float fresCoat = 0.04 + 0.96 * spow(1.0 - NdotV, 5.0);

        vec3 envBase = sampleEnv(R, 0.24, uRoadZ);
        vec3 envClear = sampleEnv(R, 0.035, uRoadZ);

        // Soft vertical AO & curvature shading around lower sills/bumper
        float hAO = smoothstep(0.10, 0.58, vLocalPos.y);
        vec3 amb = mix(uGroundBounce, uSkyHorizon, N.y * 0.5 + 0.5) * 0.40;
        vec3 diff = base * (amb + uSunColor * NdotL * 0.62) * (0.52 + 0.48 * hAO);

        // Subtle red backlight bounce right below the continuous taillight bar on rear bumper
        float rearBounce = smoothstep(2.05, 2.34, vLocalPos.z) * exp(-spow((vLocalPos.y - 0.72) * 7.5, 2.0));
        vec3 tailBounceCol = vec3(1.0, 0.09, 0.05) * rearBounce * (0.28 + uBrake * 0.55) * max(0.2, -N.y * 0.5 + 0.5) * uLights;

        float specBase = ggx(NdotH, 0.26) * (0.35 + flake * 3.0) * NdotL;
        float specClear = ggx(NdotH, 0.04) * 0.75 * NdotL;

        // Rain micro-droplets on paint when raining
        if (uRain > 0.15) {
          float drop = smoothstep(0.84, 0.96, noise2(vLocalPos.xz * 48.0 + vec2(0.0, vLocalPos.y * 28.0)));
          vec3 dN = normalize(N + vec3(drop * 0.25, 0.0, drop * 0.25));
          specClear += ggx(max(dot(dN, H), 0.0), 0.03) * drop * uRain * 0.8;
        }

        col = diff * (1.0 - fresBase * 0.45)
            + mix(base, vec3(1.0), 0.15) * envBase * 0.48 * hAO
            + envClear * (fresCoat * 1.12 + 0.09)
            + mix(base, vec3(1.0), 0.68) * specBase * 0.35
            + vec3(1.0) * specClear
            + tailBounceCol;
        // длинный блик по плечу кузова
        col += envClear * smoothstep(0.55, 0.95, 1.0 - abs(N.y - 0.45) * 2.0) * 0.22;
        // панорамная тёмная крыша (только машина игрока)
        if (vColor.a > 0.98) {
          float roof = smoothstep(1.28, 1.31, vLocalPos.y) * (1.0 - smoothstep(0.50, 0.53, abs(vLocalPos.x)))
                     * smoothstep(-0.55, -0.48, vLocalPos.z) * (1.0 - smoothstep(0.80, 0.88, vLocalPos.z));
          vec3 roofCol = vec3(0.008, 0.012, 0.016) + envClear * (0.12 + fresCoat) + vec3(1.0) * specClear;
          col = mix(col, roofCol, roof);
        }
      }
      // ---- 1: Gloss Black / Carbon Weave / Smoked Acrylic Trim ----
      else if (mat < 1.5) {
        vec3 base = vColor.rgb;
        // Subtle 2x2 diagonal twill carbon fiber weave on wing/diffuser (a < 0.55)
        if (vColor.a < 0.55) {
          float w = sin((vLocalPos.x + vLocalPos.z) * 185.0) * sin((vLocalPos.x - vLocalPos.z) * 185.0);
          base *= (0.84 + 0.30 * smoothstep(-0.2, 0.4, w));
        }
        float fres = 0.07 + 0.93 * spow(1.0 - NdotV, 3.8);
        vec3 env = sampleEnv(R, 0.07, uRoadZ);
        col = base * (mix(uGroundBounce, uSkyHorizon, 0.5) * 0.34 + uSunColor * NdotL * 0.45)
            + env * fres * 0.82
            + vec3(1.0) * ggx(NdotH, 0.08) * 0.28 * NdotL;
      }
      // ---- 2: Tinted Automotive Glass (with subtle canopy reflection & defroster lines) ----
      else if (mat < 2.5) {
        float fres = 0.24 + 0.76 * spow(1.0 - NdotV, 2.6);
        vec3 tint = vec3(0.02, 0.035, 0.042);
        vec3 env = sampleEnv(R, 0.018, uRoadZ);
        col = mix(tint, env * 1.08, fres) + uSunColor * ggx(NdotH, 0.035) * 0.45 * NdotL;
        float glint = smoothstep(0.93, 1.0, sin(vLocalPos.z * 3.1 + vLocalPos.y * 5.5 + R.x * 2.0));
        col += uSkyHorizon * glint * 0.16;
        // Delicate heated rear windshield defroster lines on rear fastback glass
        if (vLocalPos.z > 0.65 && vLocalPos.y > 0.96 && vLocalPos.y < 1.33 && abs(vLocalPos.x) < 0.60) {
          float line = smoothstep(0.92, 0.99, abs(sin(vLocalPos.y * 135.0)));
          col = mix(col, vec3(0.28, 0.20, 0.14), line * 0.22);
        }
        // Subtle light rain droplets on glass
        if (uRain > 0.15) {
          float dr = smoothstep(0.82, 0.94, noise2(vLocalPos.xz * 42.0 - vec2(0.0, uTime * 0.6 * uRain)));
          col += env * dr * 0.45 * uRain;
        }
      }
      // ---- 3: Machined Alloy / Chrome / Exhaust / Brake Rotor / Caliper ----
      else if (mat < 3.5) {
        float rough = vColor.a < 0.55 ? 0.26 : 0.12;
        float fres = 0.42 + 0.58 * spow(1.0 - NdotV, 3.0);
        vec3 env = sampleEnv(R, rough, uRoadZ);
        col = vColor.rgb * (0.28 + env * 0.92) + vColor.rgb * uSunColor * NdotL * 0.48
            + vec3(1.0) * ggx(NdotH, rough) * 0.35 * fres * max(0.2, NdotL);
      }
      // ---- 4: Matte Rubber / Tire Tread / Dark Recessed Vent ----
      else if (mat < 4.5) {
        float amb = mix(0.24, 0.52, N.y * 0.5 + 0.5);
        col = vColor.rgb * (mix(uGroundBounce, uSkyHorizon, 0.35) * amb + uSunColor * NdotL * 0.42);
        // Subtle wet sheen on tires
        float wFres = 0.04 + 0.42 * spow(1.0 - NdotV, 3.2) * uWetness;
        col += sampleEnv(R, 0.32, uRoadZ) * wFres * 0.38;
      }
      // ---- 5: HDR Emissive LED Lights (Taillight Bar, Headlights, Bollard Reflectors) ----
      else if (mat < 5.5) {
        float lensRib = 0.90 + 0.10 * sin(vLocalPos.x * 160.0);
        // Center-hot bright laser LED core fading slightly at vertical bezel edges
        vec3 em = vColor.rgb * uEmissive * lensRib;
        col = em + vec3(1.0, 0.95, 0.9) * spow(1.0 - NdotV, 3.0) * 0.22 * min(uEmissive, 2.5);
      }
      // ---- 6: Photoreal Wet Alpine Mountain Asphalt (Normal-mapped + Mirror Puddles + Real Streaks!) ----
      else if (mat < 6.5) {
        vec2 uv = vec2(vUv.x, vUv.y + uRoadZ * 0.075);
        vec3 tex = texture(uRoadTex, uv).rgb;
        vec3 nmSample = texture(uRoadNormTex, uv).rgb;
        // Packed normal map: R = dX, G = dZ, B = puddle/wetness mask
        float nx = (nmSample.r * 2.0 - 1.0);
        float nz = (nmSample.g * 2.0 - 1.0);
        float basePuddleMask = nmSample.b;

        // Large-scale organic puddle pools along tire ruts & road crown
        vec2 wp = vec2(vWorldPos.x * 0.28, (vWorldPos.z - uRoadZ) * 0.085);
        float macro = fbm(wp) * 0.72 + basePuddleMask * 0.42;
        float puddle = smoothstep(0.46, 0.78, macro) * uWetness;
        float damp = clamp(uWetness * 0.72 + puddle * 0.28, 0.0, 1.0);

        // Animated rain ripples inside puddles during rain/fog mode
        float ripple = 0.0;
        if (uRain > 0.1 && puddle > 0.2) {
          vec2 rp = vec2(vWorldPos.x * 5.2, (vWorldPos.z - uRoadZ) * 5.2);
          float cell = floor(rp.x) * 13.7 + floor(rp.y) * 29.3;
          float t = fract(uTime * 1.8 + hash21(floor(rp)));
          float d = length(fract(rp) - 0.5);
          ripple = sin((d - t * 0.45) * 42.0) * exp(-d * 9.0) * (1.0 - t) * smoothstep(0.0, 0.08, t) * uRain * puddle;
        }

        // Smooth glossy puddles vs rough wet aggregate asphalt
        float bumpScale = mix(0.26, 0.015, puddle);
        vec3 rN = normalize(vec3(nx * bumpScale + ripple * 0.18, 1.0, nz * bumpScale + ripple * 0.18));
        vec3 rR = reflect(-V, rN);
        float rNdotV = max(dot(rN, V), 0.001);
        float rNdotL = max(dot(rN, L), 0.0);
        float rNdotH = max(dot(rN, H), 0.0);

        // Dappled golden forest light bands sliding across the winding road
        float dappleWave = sin((vWorldPos.z - uRoadZ) * 0.13 + fbm(vec2(vWorldPos.x * 0.24, (vWorldPos.z - uRoadZ) * 0.045)) * 3.8);
        float dapple = mix(smoothstep(0.18, 0.76, dappleWave), 1.0, uIsNight * 0.8);
        float sunVis = (0.34 + 0.86 * dapple) * mix(1.0, 0.28, uRain * 0.65);

        // Wet asphalt gets noticeably darker (water fills micro-pores)
        vec3 albedo = tex * mix(1.0, 0.34, damp * 0.6 + puddle * 0.5);
        // Subtle moss/leaf grit darkening on road shoulders
        float edgeGrime = smoothstep(0.32, 0.50, abs(vUv.x - 0.5));
        albedo = mix(albedo, albedo * vec3(0.76, 0.80, 0.62), edgeGrime * 0.45);

        vec3 amb = mix(uGroundBounce, uSkyHorizon, 0.55) * 0.38;
        col = albedo * (amb + uSunColor * rNdotL * sunVis);

        // Crisp sun specular path along wet asphalt & dazzling puddle mirror reflection
        float specRough = mix(0.34, 0.032, puddle);
        col += uSunColor * ggx(rNdotH, specRough) * mix(0.12, 0.55, puddle) * rNdotL * sunVis;

        float fres = mix(0.06, 0.18, puddle) + mix(0.45, 0.94, puddle) * spow(1.0 - rNdotV, 3.6);
        vec3 env = sampleEnv(rR, mix(0.36, 0.03, puddle), uRoadZ);
        col = mix(col, env * mix(0.75, 1.05, puddle), fres * mix(0.28, 0.86, puddle));

        // Grounded Contact AO shadow directly underneath the Changan UNI-V + 4 individual tire shadows
        float carAO = softBoxAO(vec2(vWorldPos.x, vRelZ), vec2(uCarPos.x, 0.02), vec2(0.84, 2.02), 0.72);
        float tireAO = softBoxAO(vec2(vWorldPos.x, vRelZ), vec2(uCarPos.x - 0.86, -1.42), vec2(0.16, 0.28), 0.28)
                     + softBoxAO(vec2(vWorldPos.x, vRelZ), vec2(uCarPos.x + 0.86, -1.42), vec2(0.16, 0.28), 0.28)
                     + softBoxAO(vec2(vWorldPos.x, vRelZ), vec2(uCarPos.x - 0.86,  1.38), vec2(0.16, 0.28), 0.28)
                     + softBoxAO(vec2(vWorldPos.x, vRelZ), vec2(uCarPos.x + 0.86,  1.38), vec2(0.16, 0.28), 0.28);
        col *= (1.0 - clamp(carAO * 0.76 + tireAO * 0.36, 0.0, 0.90));

        // Iconic blazing red LED taillight bar stretched reflection on wet asphalt behind the car!
        float back = vRelZ;
        if (uLights > 0.5 && back > -0.1 && back < 26.0) {
          float dxL = vWorldPos.x - (uCarPos.x - 0.56);
          float dxC = vWorldPos.x - uCarPos.x;
          float dxR = vWorldPos.x - (uCarPos.x + 0.56);
          float spread = 0.22 + back * 0.055;
          float bar = exp(-dxC * dxC / (0.62 + back * 0.14)) * 0.65
                    + exp(-dxL * dxL / spread) * 0.45
                    + exp(-dxR * dxR / spread) * 0.45;
          float streak = exp(-back * mix(0.26, 0.13, puddle)) * smoothstep(0.6, 2.5, back);
          float glossBoost = 0.28 + puddle * 1.45 + (1.0 - rNdotV) * 0.55;
          float brakeMult = 1.0 + uBrake * 2.1 + uBoost * 0.45;
          col += vec3(1.15, 0.09, 0.05) * bar * streak * glossBoost * brakeMult * (0.72 + nx * 0.55);
        }

        // Player LED Headlight cones projecting ahead on the wet pass
        float fwd = -vRelZ;
        if (uLights > 0.5 && fwd > 0.6 && fwd < 68.0) {
          float dxL = vWorldPos.x - (uCarPos.x - 0.72);
          float dxR = vWorldPos.x - (uCarPos.x + 0.72);
          float sp = 0.78 + fwd * 0.115;
          float beam = exp(-(dxL * dxL) / (sp * sp)) + exp(-(dxR * dxR) / (sp * sp));
          float reach = exp(-fwd * 0.036) * smoothstep(0.6, 2.8, fwd);
          col += vec3(1.0, 0.94, 0.84) * beam * reach * mix(0.32, 1.85, uIsNight);
        }

        // Traffic car headlight / taillight puddle reflections
        for (int i = 0; i < 4; i++) {
          vec3 tp = uTrafficPos[i];
          if (tp.z > -190.0 && tp.z < 20.0) {
            float tz = vRelZ - tp.z;
            float tdx = vWorldPos.x - tp.x;
            float shT = softBoxAO(vec2(vWorldPos.x, vRelZ), vec2(tp.x, tp.z), vec2(0.84, 2.0), 0.7);
            col *= (1.0 - shT * 0.7);
            if (uTrafficDir[i] < 0.0) {
              // Same direction: red taillight streak behind traffic car
              if (tz > 1.2 && tz < 18.0) {
                float tr = exp(-tdx * tdx / (0.4 + tz * 0.1)) * exp(-tz * 0.25) * smoothstep(1.2, 2.4, tz);
                col += vec3(1.0, 0.1, 0.05) * tr * (0.25 + puddle * 0.95);
              }
            } else {
              // Oncoming: warm white/yellow headlight streak toward player
              if (tz > 1.0 && tz < 36.0) {
                float th = exp(-tdx * tdx / (0.55 + tz * 0.12)) * exp(-tz * 0.12) * smoothstep(1.0, 2.8, tz);
                col += vec3(1.0, 0.90, 0.72) * th * (0.35 + puddle * 1.15) * mix(0.5, 1.4, uIsNight);
              }
            }
          }
        }
      }
      // ---- 7: Mossy Stratified Alpine Rock Cliff / Terrain / Gravel / Concrete Curb ----
      else if (mat < 7.5) {
        vec2 ruv;
        if (vColor.a > 0.96) {
          // Procedural stratified rock UV (triplanar-ish blend)
          ruv = vec2(vWorldPos.z - uRoadZ, vWorldPos.y) * 0.16;
          if (abs(N.y) > 0.6) ruv = vec2(vWorldPos.x, vWorldPos.z - uRoadZ) * 0.18;
          vec3 rock = texture(uRockTex, ruv).rgb;
          float moss = smoothstep(0.32, 0.78, N.y + (fbm(vec2(vWorldPos.x * 0.45, (vWorldPos.z - uRoadZ) * 0.45)) - 0.5) * 0.45);
          vec3 mossCol = vec3(0.11, 0.19, 0.08) * (0.75 + 0.5 * noise2(ruv * 3.0));
          vec3 base = mix(rock * vColor.rgb * 2.1, mossCol, moss * 0.85);
          float damp = mix(1.0, 0.62, uWetness * (0.4 + 0.6 * smoothstep(0.5, 0.95, N.y)));
          vec3 amb = mix(uGroundBounce, uSkyHorizon, N.y * 0.5 + 0.5) * 0.48;
          float wetSpec = ggx(NdotH, 0.28) * 0.14 * uWetness * NdotL;
          col = base * damp * (amb + uSunColor * NdotL * 0.68) + uSunColor * wetSpec;
        } else if (vColor.a > 0.84) {
          // Tree bark
          vec3 bark = texture(uBarkTex, vUv).rgb;
          vec3 amb = mix(uGroundBounce, uSkyHorizon, 0.35) * 0.42;
          col = bark * (amb + uSunColor * NdotL * 0.55);
        } else {
          // Concrete curb, gravel, dirt shoulder, sign posts
          float n = fbm(vec2(vWorldPos.x * 0.9, (vWorldPos.z - uRoadZ) * 0.6)) * 0.35 + 0.80;
          vec3 amb = mix(uGroundBounce, uSkyHorizon, N.y * 0.5 + 0.5) * 0.46;
          col = vColor.rgb * n * (amb + uSunColor * NdotL * 0.62);
          col *= mix(1.0, 0.72, uWetness * 0.5);
        }
      }
      // ---- 8: Warning Road Sign & Crisp European License Plate ----
      else if (mat < 8.5) {
        vec3 tex = vColor.a > 0.65 ? texture(uSignTex, vUv).rgb : texture(uPlateTex, vUv).rgb;
        vec3 amb = mix(uGroundBounce, uSkyHorizon, 0.5) * 0.58;
        col = tex * (amb + uSunColor * NdotL * 0.52);
        // Subtle reflective sign glints at night
        if (vColor.a > 0.65) col += tex * uIsNight * 0.45 * spow(NdotV, 2.0);
        // License plate subtle overhead illumination at night
        if (vColor.a <= 0.65) col += tex * (0.14 + uIsNight * 0.78);
      }
      // ---- 9: Reflective Misty Alpine Lake ----
      else if (mat < 9.5) {
        vec2 wuv = vec2(vWorldPos.x * 0.42, (vWorldPos.z - uRoadZ) * 0.36 + uTime * 0.16);
        float rx = (fbm(wuv) - 0.5) * 0.08 + (noise2(wuv * 3.8 - uTime * 0.32) - 0.5) * 0.04;
        float rz = (fbm(wuv + vec2(4.2, 9.1)) - 0.5) * 0.08 + (noise2(wuv * 4.1 + uTime * 0.25) - 0.5) * 0.04;
        vec3 wN = normalize(vec3(rx, 1.0, rz));
        vec3 wR = reflect(-V, wN);
        float fres = 0.24 + 0.76 * spow(1.0 - max(dot(wN, V), 0.0), 3.4);
        vec3 waterDeep = vec3(0.035, 0.075, 0.085);
        vec3 env = sampleEnv(wR, 0.055, uRoadZ);
        col = mix(waterDeep, env, fres) + uSunColor * ggx(max(dot(wN, H), 0.0), 0.06) * 0.9;
      }
      // ---- 10: Alpha-Cutout Organic Foliage Cards (Pine Needles & Beech/Olive Leaves) ----
      else if (mat < 10.5) {
        vec4 tex = texture(uFoliageTex, vUv);
        if (tex.a < 0.32) discard;
        alpha = tex.a;
        vec3 amb = mix(uGroundBounce * 0.9, uSkyHorizon * 0.95, clamp(N.y * 0.5 + 0.5, 0.0, 1.0)) * 0.48;
        // Dramatic warm golden translucent subsurface leaf backlight!
        float backLit = spow(max(dot(V, -L), 0.0), 2.6) * 0.85;
        float dL = max(dot(N, L) * 0.5 + 0.5, 0.0); // wrap lighting for lush soft canopy
        float hAO = clamp(0.45 + 0.55 * smoothstep(2.0, 10.0, vLocalPos.y), 0.45, 1.0);
        col = tex.rgb * vColor.rgb * hAO * (amb + uSunColor * (dL * 0.52 + backLit * 0.72));
        // Slight damp specular shimmer on leaves
        col += sampleEnv(R, 0.35, uRoadZ) * 0.08 * uWetness;
      }
      // ---- 11: Galvanized Corrugated Steel W-Beam Guardrail ----
      else {
        float streak = fbm(vec2((vWorldPos.z - uRoadZ) * 0.14, vWorldPos.y * 3.2)) * 0.25 + 0.85;
        float fres = 0.28 + 0.72 * spow(1.0 - NdotV, 3.0);
        vec3 env = sampleEnv(R, 0.22, uRoadZ);
        vec3 base = vColor.rgb * streak;
        // Subtle moss/grime near lower edge of guardrail
        base = mix(base, base * vec3(0.55, 0.60, 0.45), smoothstep(0.55, 0.32, vWorldPos.y) * 0.55);
        col = base * (mix(uGroundBounce, uSkyHorizon, 0.5) * 0.36 + uSunColor * NdotL * 0.55)
            + env * fres * 0.58
            + uSunColor * ggx(NdotH, 0.18) * 0.42 * NdotL;
      }

      // Layered Alpine Valley Aerial Perspective Fog (warmer toward the sun!)
      float f = 1.0 - exp(-spow(vDist * uFogDensity, 1.18));
      float sunFog = spow(max(dot(-V, L), 0.0), 3.6);
      vec3 fogCol = mix(uFogColor, uSunColor * 0.92, sunFog * mix(0.52, 0.05, uIsNight));
      col = mix(col, fogCol, clamp(f, 0.0, 1.0));

      // Output linear HDR (scaled if RGBA8 fallback)
      if (any(isnan(col))) col = uFogColor;
      outColor = vec4(clamp(col * uHdrScale, 0.0, 65000.0), alpha);
    }`;

    const SKY_VERT = `#version 300 es
    precision highp float;
    const vec2 P[3] = vec2[3](vec2(-1,-1), vec2(3,-1), vec2(-1,3));
    out vec2 vNdc;
    void main() { vNdc = P[gl_VertexID]; gl_Position = vec4(vNdc, 0.9999, 1.0); }`;

    const SKY_FRAG = `#version 300 es
    precision highp float;
    // Защита от NaN (чёрные пятна) на мобильных GPU: основание степени всегда положительное
    float spow(float x, float y) { return pow(max(x, 1e-5), y); }
    in vec2 vNdc;
    uniform mat4 uInvVP;
    uniform vec3 uSunDir, uSunColor, uSkyZenith, uSkyHorizon, uFogColor;
    uniform float uTime, uIsNight, uHdrScale;
    out vec4 outColor;

    float hash21(vec2 p) { p = fract(p * vec2(234.34, 435.345)); p += dot(p, p + 34.23); return fract(p.x * p.y); }
    float noise2(vec2 p) {
      vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
                 mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x), f.y);
    }
    float fbm(vec2 p) {
      float s = 0.0, a = 0.5;
      for (int i = 0; i < 4; i++) { s += a * noise2(p); p *= 2.05; a *= 0.5; }
      return s;
    }

    void main() {
      vec4 wp = uInvVP * vec4(vNdc, 1.0, 1.0);
      vec3 dir = normalize(wp.xyz / wp.w);
      vec3 L = normalize(uSunDir);
      float up = clamp(dir.y, 0.0, 1.0);
      float sd = max(dot(dir, L), 0.0);

      // Rich sky gradient
      vec3 col = mix(uSkyHorizon, uSkyZenith, spow(up, 0.52));
      col = mix(col, uFogColor * 1.1, exp(-abs(dir.y) * 5.8) * 0.65);

      // Night stars
      if (uIsNight > 0.45 && up > 0.08) {
        vec2 suv = floor(dir.xz / (up + 0.3) * 180.0);
        float st = hash21(suv);
        if (st > 0.994) col += vec3(0.9, 0.94, 1.0) * (st - 0.994) * 180.0 * uIsNight;
      }

      // Soft sunlit stratified valley clouds
      if (dir.y > 0.02) {
        vec2 cuv = dir.xz / (dir.y + 0.18) * 1.15 + vec2(uTime * 0.004, uTime * 0.007);
        float c = fbm(cuv);
        vec3 cloudLit = mix(uSkyHorizon * 1.15, uSunColor * 1.45, spow(sd, 2.2) * 0.72);
        vec3 cloudDark = mix(uSkyZenith * 0.72, uFogColor * 0.95, 0.45);
        vec3 cloudCol = mix(cloudDark, cloudLit, smoothstep(0.35, 0.78, c + spow(sd, 2.0) * 0.25));
        c += (noise2(cuv * 3.1) - 0.5) * 0.28;
        col = mix(col, cloudCol, smoothstep(0.40, 0.70, c) * smoothstep(0.02, 0.18, dir.y) * 0.82);
      }

      // Dramatic glowing sun disc & warm Mie halo shining right down Passo Sera
      col += uSunColor * (spow(sd, 520.0) * 2.0 + spow(sd, 36.0) * 0.30 + spow(sd, 4.5) * 0.10);

      // Multi-layered misty Dolomites/Alps jagged mountain silhouettes
      float ang = atan(dir.x, dir.z);
      vec2 ring = vec2(cos(ang), sin(ang));
      float crag = 1.0 - abs(noise2(ring * 6.0 + 3.0) * 2.0 - 1.0);
      float farPeak = 0.05 + crag * crag * 0.13 + fbm(ring * 17.0) * 0.045;
      float midPeak = (sin(ang * 5.6 + 2.3) * 0.50 + sin(ang * 13.5) * 0.28 + sin(ang * 27.0) * 0.10) * 0.058 + 0.048;
      float nearPeak = (sin(ang * 7.2 + 4.1) * 0.45 + sin(ang * 17.0) * 0.22) * 0.036 + 0.015;

      // Snow-dusted misty far ridge
      float mFar = smoothstep(farPeak + 0.004, farPeak - 0.004, dir.y);
      vec3 farCol = mix(uFogColor * 1.05, uSkyZenith * 0.58, 0.38) + uSunColor * spow(sd, 3.0) * 0.22;
      float snowLine = farPeak - 0.035 - noise2(ring * 55.0 + dir.y * 30.0) * 0.04;
      float snow = smoothstep(snowLine - 0.004, snowLine + 0.004, dir.y) * smoothstep(0.085, 0.12, farPeak);
      float face = smoothstep(0.35, 0.65, noise2(vec2(ang * 38.0 + dir.y * 90.0, dir.y * 25.0)));
      vec3 snowCol = mix(uSkyZenith * 0.9 + uSkyHorizon * 0.25, uSkyHorizon * 1.12 + uSunColor * 0.12, face) * mix(1.0, 0.5, uIsNight);
      farCol = mix(farCol * mix(0.82, 1.1, face), snowCol, snow);
      col = mix(col, farCol, mFar * 0.9);

      float mMid = smoothstep(midPeak + 0.003, midPeak - 0.003, dir.y);
      vec3 midCol = mix(uFogColor * 0.72, vec3(0.11, 0.16, 0.13), 0.55) + uSunColor * spow(sd, 4.0) * 0.15;
      col = mix(col, midCol, mMid * 0.88);

      float mNear = smoothstep(nearPeak + 0.003, nearPeak - 0.003, dir.y);
      vec3 nearCol = mix(vec3(0.06, 0.09, 0.07), uFogColor * 0.52, 0.50);
      col = mix(col, nearCol, mNear * 0.94);

      if (any(isnan(col))) col = uFogColor;
      outColor = vec4(clamp(col * uHdrScale, 0.0, 65000.0), 1.0);
    }`;

    // Fullscreen Post-Process Shaders
    const FS_VERT = `#version 300 es
    precision highp float;
    const vec2 P[3] = vec2[3](vec2(-1,-1), vec2(3,-1), vec2(-1,3));
    out vec2 vUv;
    void main() { vUv = P[gl_VertexID] * 0.5 + 0.5; gl_Position = vec4(P[gl_VertexID], 0.0, 1.0); }`;

    const BRIGHT_FRAG = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uTex;
    uniform float uThreshold, uInvHdrScale;
    out vec4 outColor;
    void main() {
      vec3 c = texture(uTex, vUv).rgb * uInvHdrScale;
      float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
      float soft = smoothstep(uThreshold * 0.65, uThreshold * 1.45, lum);
      // Also strongly preserve pure saturated reds (UNI-V taillight bar optical bloom!)
      float redBoost = smoothstep(0.55, 1.25, c.r - max(c.g, c.b) * 0.75);
      outColor = vec4(c * max(soft, redBoost * 0.95) * (1.0 / uInvHdrScale), 1.0);
    }`;

    const BLUR_FRAG = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uTex;
    uniform vec2 uDir;
    out vec4 outColor;
    void main() {
      // 9-tap silky Gaussian blur
      vec3 s = texture(uTex, vUv).rgb * 0.227027;
      s += texture(uTex, vUv + uDir * 1.3846).rgb * 0.316216;
      s += texture(uTex, vUv - uDir * 1.3846).rgb * 0.316216;
      s += texture(uTex, vUv + uDir * 3.2308).rgb * 0.070270;
      s += texture(uTex, vUv - uDir * 3.2308).rgb * 0.070270;
      outColor = vec4(s, 1.0);
    }`;

    const COMPOSITE_FRAG = `#version 300 es
    precision highp float;
    // Защита от NaN (чёрные пятна) на мобильных GPU: основание степени всегда положительное
    float spow(float x, float y) { return pow(max(x, 1e-5), y); }
    in vec2 vUv;
    uniform sampler2D uScene, uBloom;
    uniform vec2 uSunScreen;
    uniform vec3 uSunColor;
    uniform float uInvHdrScale, uRays, uSpeedNorm, uBoost, uTime, uBloomStr, uRaySamples;
    out vec4 outColor;

    float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }

    void main() {
      vec2 uv = vUv;
      vec2 centered = uv - 0.5;
      float distC = length(centered);

      // Subtle cinematic radial chromatic aberration + speed zoom blur during fast boost
      float ca = (0.0005 + uSpeedNorm * 0.0014 + uBoost * 0.0020) * distC;
      vec3 col;
      col.r = texture(uScene, uv + centered * ca).r;
      col.g = texture(uScene, uv).g;
      col.b = texture(uScene, uv - centered * ca).b;

      // Motion blur: радиальное размытие от точки схода, растёт со скоростью; машина в центре остаётся чёткой
      float mbK = smoothstep(0.12, 0.62, uSpeedNorm) * (1.0 + uBoost * 0.5);
      if (mbK > 0.01) {
        vec2 fromC = uv - vec2(0.5, 0.52);
        float edge = smoothstep(0.14, 0.58, length(fromC * vec2(1.15, 1.0)));
        vec2 mbDir = -fromC * 0.075 * mbK * edge;
        float jit = ign(gl_FragCoord.xy);
        vec3 acc = col;
        for (int i = 1; i < 8; i++) acc += texture(uScene, uv + mbDir * ((float(i) + jit - 0.5) / 7.0)).rgb;
        col = acc / 8.0;
      }

      vec3 bloom = texture(uBloom, uv).rgb;
      col = (col + bloom * uBloomStr) * uInvHdrScale;

      // TRUE Screen-Space Volumetric Crepuscular God Rays shining between the forest trees!
      if (uRays > 0.02) {
        vec2 sunPos = clamp(uSunScreen, vec2(-0.4), vec2(1.4));
        vec2 delta = (sunPos - uv) * 0.036;
        float jitter = ign(gl_FragCoord.xy);
        vec2 ruv = uv + delta * jitter;
        vec3 rays = vec3(0.0);
        float decay = 1.0;
        const int MAX_STEPS = 16;
        float activeSteps = max(8.0, min(uRaySamples, 16.0));
        for (int i = 0; i < MAX_STEPS; i++) {
          if (float(i) >= activeSteps) break;
          ruv += delta * (24.0 / activeSteps);
          vec3 s = texture(uScene, clamp(ruv, 0.001, 0.999)).rgb * uInvHdrScale;
          float lum = max(0.0, dot(s, vec3(0.30, 0.55, 0.15)) - 0.72);
          rays += s * clamp(lum, 0.0, 2.2) * decay;
          decay *= 0.89;
        }
        col += (rays / activeSteps) * uSunColor * uRays * 0.62;
      }

      // Photographic subtle color grade: lush olive shadows, warm golden dawn highlights
      float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(col, col * vec3(0.95, 1.02, 0.96), (1.0 - smoothstep(0.0, 0.45, lum)) * 0.25);
      col = mix(col, col * vec3(1.04, 1.01, 0.95), smoothstep(0.35, 1.25, lum) * 0.22);

      // Gentle exposure & ACES Filmic Tone Mapping
      col *= 0.84;
      col = (col * (2.51 * col + 0.03)) / (col * (2.43 * col + 0.59) + 0.14);

      // чуть больше контраста и цвета: прохладные тени, тёплые света
      float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(vec3(luma), col, 1.12);
      col *= mix(vec3(0.95, 0.99, 1.06), vec3(1.05, 1.01, 0.95), smoothstep(0.08, 0.7, luma));
      col = clamp(mix(col, col * col * (3.0 - 2.0 * col), 0.22), 0.0, 1.0);

      // Delicate optical lens vignette
      float vig = 1.0 - smoothstep(0.46, 1.08, distC * 1.22) * 0.40;
      col *= vig;

      // Subtle anti-banding cinematic film grain
      col += (ign(gl_FragCoord.xy + fract(uTime) * 37.0) - 0.5) * 0.009;

      // Gamma encoding (sRGB)
      col = pow(max(col, vec3(1e-5)), vec3(1.0 / 2.2));
      outColor = vec4(col, 1.0);
    }`;

    function compile(type, src) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) + "\n\n" + src);
      return sh;
    }
    function makeProg(vs, fs) {
      const p = gl.createProgram();
      gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
      gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      return p;
    }

    let mainProg, skyProg, brightProg, blurProg, compProg;
    try {
      mainProg = makeProg(MAIN_VERT, MAIN_FRAG);
      skyProg = makeProg(SKY_VERT, SKY_FRAG);
      brightProg = makeProg(FS_VERT, BRIGHT_FRAG);
      blurProg = makeProg(FS_VERT, BLUR_FRAG);
      compProg = makeProg(FS_VERT, COMPOSITE_FRAG);
    } catch (e) { showError(e.message); return; }

    const U = {};
    ["uProj","uView","uModel","uUseCurve","uRoadZ","uCurveA","uCurveB","uHillA","uTime","uWind",
     "uCamPos","uSunDir","uSunColor","uSkyZenith","uSkyHorizon","uFogColor","uGroundBounce",
     "uCarPaint","uCarPos","uFogDensity","uIsNight","uWetness","uRain","uBrake","uBoost","uLights","uClipMin","uClipMax","uEmissive","uHdrScale",
     "uTrafficPos","uTrafficDir",
     "uRoadTex","uRoadNormTex","uRockTex","uFoliageTex","uSignTex","uPlateTex","uBarkTex"]
     .forEach(n => U[n] = gl.getUniformLocation(mainProg, n));

    const SU = {};
    ["uInvVP","uSunDir","uSunColor","uSkyZenith","uSkyHorizon","uFogColor","uTime","uIsNight","uHdrScale"]
      .forEach(n => SU[n] = gl.getUniformLocation(skyProg, n));

    const BU = {
      uTex: gl.getUniformLocation(brightProg, "uTex"),
      uThreshold: gl.getUniformLocation(brightProg, "uThreshold"),
      uInvHdrScale: gl.getUniformLocation(brightProg, "uInvHdrScale")
    };
    const BLU = {
      uTex: gl.getUniformLocation(blurProg, "uTex"),
      uDir: gl.getUniformLocation(blurProg, "uDir")
    };
    const CU = {};
    ["uScene","uBloom","uSunScreen","uSunColor","uInvHdrScale","uRays","uSpeedNorm","uBoost","uTime","uBloomStr","uRaySamples"]
      .forEach(n => CU[n] = gl.getUniformLocation(compProg, n));

    // ==================== FRAMEBUFFERS (HDR Scene + Bloom Ping-Pong) ====================
    function makeTex(w, h, internal, fmt, type) {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, fmt, type, null);
      const filt = (type === gl.HALF_FLOAT && !extLinearFloat && !extColorHalf) ? gl.NEAREST : gl.LINEAR;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    }

    let sceneFbo = null, sceneTex = null, sceneDepth = null;
    let bloomFboA = null, bloomTexA = null, bloomFboB = null, bloomTexB = null;
    let fboW = 0, fboH = 0, bloomW = 0, bloomH = 0;

    let activeHdrScale = HDR_SCALE;

    function destroyFBOs() {
      [sceneFbo, bloomFboA, bloomFboB].forEach(f => f && gl.deleteFramebuffer(f));
      [sceneTex, bloomTexA, bloomTexB].forEach(t => t && gl.deleteTexture(t));
      if (sceneDepth) gl.deleteRenderbuffer(sceneDepth);
      sceneFbo = bloomFboA = bloomFboB = sceneTex = bloomTexA = bloomTexB = sceneDepth = null;
    }

    function createFBOs(w, h) {
      destroyFBOs();
      fboW = Math.max(2, w);
      fboH = Math.max(2, h);
      bloomW = Math.max(2, Math.floor(fboW / 4));
      bloomH = Math.max(2, Math.floor(fboH / 4));

      let useInt = HDR_INTERNAL, useType = HDR_TYPE;
      activeHdrScale = HDR_SCALE;

      sceneFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFbo);
      sceneTex = makeTex(fboW, fboH, useInt, gl.RGBA, useType);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sceneTex, 0);

      sceneDepth = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, sceneDepth);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, fboW, fboH);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, sceneDepth);

      // Verify completeness; fallback to RGBA8 if device rejects RGBA16F
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        gl.deleteTexture(sceneTex);
        useInt = gl.RGBA8; useType = gl.UNSIGNED_BYTE; activeHdrScale = 0.25;
        sceneTex = makeTex(fboW, fboH, useInt, gl.RGBA, useType);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sceneTex, 0);
      }

      bloomFboA = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomFboA);
      bloomTexA = makeTex(bloomW, bloomH, useInt, gl.RGBA, useType);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, bloomTexA, 0);

      bloomFboB = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomFboB);
      bloomTexB = makeTex(bloomW, bloomH, useInt, gl.RGBA, useType);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, bloomTexB, 0);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    // ==================== HIGH-RES PROCEDURAL PBR TEXTURES ====================
    function makeRNG(seed) {
      let s = seed >>> 0;
      return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
    }

    function uploadCanvasTex(c, repeatS = false, repeatT = true, mipmap = true) {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
      if (mipmap) {
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      } else {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      }
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, repeatS ? gl.REPEAT : gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, repeatT ? gl.REPEAT : gl.CLAMP_TO_EDGE);
      return t;
    }

    // 1. Photoreal Wet Alpine Road Albedo + Normal/Puddle map (1024x1024)
    function createAlpineRoadMaps() {
      const S = 1024;
      const cA = document.createElement("canvas"); cA.width = S; cA.height = S;
      const ctx = cA.getContext("2d");
      const rand = makeRNG(202612);

      // Neutral cool-charcoal weathered asphalt base
      ctx.fillStyle = "#2b2f30";
      ctx.fillRect(0, 0, S, S);

      // Subtle glossy darkened tire ruts in both lanes
      [171, 512, 853].forEach(lx => {
        [-78, 78].forEach(off => {
          const g = ctx.createLinearGradient(lx + off - 62, 0, lx + off + 62, 0);
          g.addColorStop(0, "rgba(0,0,0,0)");
          g.addColorStop(0.5, "rgba(10,12,13,0.48)");
          g.addColorStop(1, "rgba(0,0,0,0)");
          ctx.fillStyle = g;
          ctx.fillRect(lx + off - 62, 0, 124, S);
        });
      });

      // Micro granite aggregate speckles + patchy tone variation
      const img = ctx.getImageData(0, 0, S, S);
      const d = img.data;
      const cN = document.createElement("canvas"); cN.width = S; cN.height = S;
      const nCtx = cN.getContext("2d");
      const nImg = nCtx.createImageData(S, S);
      const nd = nImg.data;
      const hField = new Float32Array(S * S);

      for (let y = 0; y < S; y++) {
        for (let x = 0; x < S; x++) {
          const i = y * S + x;
          const idx = i * 4;
          const u = x / S;
          const v = y / S;
          // Fine mineral speckle
          const sp = (rand() - 0.5) * 44;
          const pebble = rand() > 0.96 ? 34 : 0;
          const band = Math.sin(u * Math.PI * 6.0) * 6 + Math.sin(v * Math.PI * 4.0) * 5;
          const lum = sp + pebble + band;

          d[idx]     = clamp(d[idx] + lum, 12, 230);
          d[idx + 1] = clamp(d[idx + 1] + lum, 12, 232);
          d[idx + 2] = clamp(d[idx + 2] + lum, 14, 235);

          // Store micro height & tire-rut puddle tendency
          const rutL = Math.exp(-Math.pow((u - 0.25) * 8.5, 2));
          const rutR = Math.exp(-Math.pow((u - 0.75) * 8.5, 2));
          hField[i] = clamp(0.5 + (sp + pebble) * 0.011, 0, 1);

          // B channel holds subtle puddle mask favoring tire ruts & edges
          const edgeWet = smoothstep(0.38, 0.5, Math.abs(u - 0.5)) * 0.55;
          nd[idx + 2] = Math.floor(clamp((rutL * 0.55 + rutR * 0.55 + edgeWet + Math.sin(v * 6.28318 * 2 + u * 9.0) * 0.16), 0, 1) * 255);
          nd[idx + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);

      // Compute tangent-space normal from heightfield
      for (let y = 0; y < S; y++) {
        const yU = ((y - 1 + S) % S) * S;
        const yD = ((y + 1) % S) * S;
        for (let x = 0; x < S; x++) {
          const xL = (x - 1 + S) % S;
          const xR = (x + 1) % S;
          const dx = (hField[y * S + xR] - hField[y * S + xL]) * 1.45;
          const dy = (hField[yD + x] - hField[yU + x]) * 1.45;
          const idx = (y * S + x) * 4;
          nd[idx]     = Math.floor(clamp(0.5 - dx * 0.5, 0, 1) * 255);
          nd[idx + 1] = Math.floor(clamp(0.5 - dy * 0.5, 0, 1) * 255);
        }
      }
      nCtx.putImageData(nImg, 0, 0);

      // Subtle tar-sealed cracks
      ctx.strokeStyle = "rgba(8, 10, 11, 0.65)";
      ctx.lineWidth = 2.2;
      for (let c = 0; c < 12; c++) {
        let px = rand() * S, py = rand() * S;
        ctx.beginPath(); ctx.moveTo(px, py);
        for (let k = 0; k < 10; k++) {
          px += (rand() - 0.5) * 42; py += 16 + rand() * 32;
          ctx.lineTo(px, py);
        }
        ctx.stroke();
      }

      // Crisp weathered European white solid edge lines
      const drawWeatheredLine = (x, y, w, h, op) => {
        ctx.fillStyle = `rgba(226, 228, 222, ${op})`;
        ctx.fillRect(x, y, w, h);
        for (let k = 0; k < 45; k++) {
          ctx.fillStyle = "rgba(38, 42, 42, 0.45)";
          ctx.fillRect(x + rand() * w, y + rand() * h, 2 + rand() * 5, 4 + rand() * 16);
        }
      };
      drawWeatheredLine(34, 0, 18, S, 0.86);
      drawWeatheredLine(S - 52, 0, 18, S, 0.86);

      // Subtle dashed European center line
      for (let y = 40; y < S; y += 256) {
        drawWeatheredLine(S * 0.34 - 6, y, 12, 128, 0.78);
        drawWeatheredLine(S * 0.66 - 6, y, 12, 128, 0.78);
      }

      return {
        albedo: uploadCanvasTex(cA, false, true, true),
        normal: uploadCanvasTex(cN, false, true, true)
      };
    }

    // 2. Stratified Mossy Alpine Granite Rock Texture (512x512)
    function createRockTex() {
      const S = 512;
      const c = document.createElement("canvas"); c.width = S; c.height = S;
      const ctx = c.getContext("2d");
      const rand = makeRNG(8831);
      ctx.fillStyle = "#52524c";
      ctx.fillRect(0, 0, S, S);

      // Stratified geological bands
      for (let y = 0; y < S; y += 10) {
        const tone = 62 + Math.sin(y * 0.05) * 22 + (rand() - 0.5) * 26;
        const g = ctx.createLinearGradient(0, y, 0, y + 18);
        g.addColorStop(0, `rgb(${tone}, ${tone - 2}, ${tone - 6})`);
        g.addColorStop(1, `rgb(${tone * 0.62}, ${tone * 0.62}, ${tone * 0.58})`);
        ctx.fillStyle = g;
        ctx.fillRect(0, y, S, 18);
      }
      // Sharp fracture crevices
      for (let i = 0; i < 65; i++) {
        ctx.strokeStyle = rand() > 0.35 ? "rgba(18, 20, 17, 0.55)" : "rgba(145, 146, 134, 0.25)";
        ctx.lineWidth = 1.5 + rand() * 3.5;
        let x = rand() * S, y = rand() * S;
        ctx.beginPath(); ctx.moveTo(x, y);
        for (let s = 0; s < 6; s++) { x += (rand() - 0.3) * 65; y += (rand() - 0.5) * 32; ctx.lineTo(x, y); }
        ctx.stroke();
      }
      // Moss patches tucked into crevices
      for (let i = 0; i < 120; i++) {
        const mx = rand() * S, my = rand() * S, mr = 8 + rand() * 24;
        const g = ctx.createRadialGradient(mx, my, 0, mx, my, mr);
        g.addColorStop(0, "rgba(48, 72, 32, 0.62)");
        g.addColorStop(1, "rgba(48, 72, 32, 0)");
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(mx, my, mr, 0, Math.PI * 2); ctx.fill();
      }
      return uploadCanvasTex(c, true, true, true);
    }

    // 3. Organic Tree Bark Texture (256x512)
    function createBarkTex() {
      const c = document.createElement("canvas"); c.width = 256; c.height = 512;
      const ctx = c.getContext("2d");
      const rand = makeRNG(4477);
      ctx.fillStyle = "#32261e";
      ctx.fillRect(0, 0, 256, 512);
      for (let i = 0; i < 240; i++) {
        const x = rand() * 256, w = 2 + rand() * 8;
        ctx.fillStyle = rand() > 0.45 ? "rgba(20, 15, 11, 0.6)" : "rgba(76, 62, 48, 0.42)";
        ctx.fillRect(x, 0, w, 512);
      }
      // Subtle green moss streaks on bark
      for (let i = 0; i < 40; i++) {
        const mx = rand() * 256, my = rand() * 512, mr = 10 + rand() * 22;
        const g = ctx.createRadialGradient(mx, my, 0, mx, my, mr);
        g.addColorStop(0, "rgba(48, 68, 34, 0.45)");
        g.addColorStop(1, "rgba(48, 68, 34, 0)");
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(mx, my, mr, 0, Math.PI * 2); ctx.fill();
      }
      return uploadCanvasTex(c, true, true, true);
    }

    // 4. High-Detail Alpha-Tested Leaf & Conifer Frond Texture (512x512)
    function createFoliageTex() {
      const S = 512;
      const c = document.createElement("canvas"); c.width = S; c.height = S;
      const ctx = c.getContext("2d");
      const rand = makeRNG(99104);
      ctx.clearRect(0, 0, S, S);

      // Subtle dark interior twigs radiating from center-bottom
      ctx.strokeStyle = "rgba(42, 34, 24, 0.9)";
      ctx.lineWidth = 6;
      for (let b = 0; b < 7; b++) {
        const a = -Math.PI * 0.5 + (b - 3) * 0.42;
        ctx.beginPath(); ctx.moveTo(S * 0.5, S * 0.72);
        ctx.quadraticCurveTo(S * 0.5 + Math.cos(a) * 90, S * 0.48, S * 0.5 + Math.cos(a) * 195, S * 0.5 + Math.sin(a) * 165);
        ctx.stroke();
      }

      // Hundreds of crisp overlapping organic leaves (deep AO core + bright olive/emerald tips)
      for (let i = 0; i < 640; i++) {
        const ang = rand() * Math.PI * 2;
        const rad = Math.pow(rand(), 0.62) * (S * 0.43);
        const lx = S * 0.5 + Math.cos(ang) * rad;
        const ly = S * 0.5 + Math.sin(ang) * rad * 0.90;
        const distNorm = rad / (S * 0.43);

        // Darker leaves deep inside cluster, warm sunlit olive-gold tips outside
        const r = Math.floor(lerp(24, 96, distNorm) + (rand() - 0.5) * 28);
        const g = Math.floor(lerp(42, 128, distNorm) + (rand() - 0.5) * 32);
        const b = Math.floor(lerp(20, 48, distNorm) + (rand() - 0.5) * 16);

        ctx.save();
        ctx.translate(lx, ly);
        ctx.rotate(ang + (rand() - 0.5) * 1.4);
        ctx.fillStyle = `rgb(${clamp(r,14,175)},${clamp(g,24,185)},${clamp(b,12,95)})`;
        ctx.beginPath();
        ctx.ellipse(0, 0, 14 + rand() * 16, 6 + rand() * 7, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      return uploadCanvasTex(c, false, false, true);
    }

    // 5. Crisp European Triangular Hairpin Warning Road Sign (256x256)
    function createWarningSignTex() {
      const c = document.createElement("canvas"); c.width = 256; c.height = 256;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#eef0ea"; ctx.fillRect(0, 0, 256, 256);
      ctx.strokeStyle = "#bd1e1e"; ctx.lineWidth = 22; ctx.lineJoin = "round";
      ctx.beginPath(); ctx.moveTo(128, 22); ctx.lineTo(234, 226); ctx.lineTo(22, 226); ctx.closePath(); ctx.stroke();
      // Winding pass icon
      ctx.strokeStyle = "#181c1a"; ctx.lineWidth = 18; ctx.lineCap = "round"; ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(106, 200);
      ctx.bezierCurveTo(106, 160, 152, 152, 152, 124);
      ctx.bezierCurveTo(152, 102, 122, 96, 128, 72);
      ctx.stroke();
      return uploadCanvasTex(c, false, false, true);
    }

    // 6. Crisp European License Plate Texture ("VR 518 CS" Passo Sera tribute!)
    function createPlateTex(text) {
      const c = document.createElement("canvas"); c.width = 512; c.height = 112;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#f2f4f0"; ctx.fillRect(0, 0, 512, 112);
      // Subtle top shadow inside bumper recess
      const g = ctx.createLinearGradient(0, 0, 0, 112);
      g.addColorStop(0, "rgba(0,0,0,0.22)"); g.addColorStop(0.28, "rgba(0,0,0,0)"); g.addColorStop(1, "rgba(0,0,0,0.08)");
      ctx.fillStyle = g; ctx.fillRect(0, 0, 512, 112);
      // Thin dark metallic border
      ctx.strokeStyle = "#1a1e20"; ctx.lineWidth = 6; ctx.strokeRect(3, 3, 506, 106);
      // Left & right Italian-style blue EU strips
      ctx.fillStyle = "#153d8c"; ctx.fillRect(6, 6, 48, 100); ctx.fillRect(458, 6, 48, 100);
      ctx.fillStyle = "#f5d142";
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        ctx.beginPath(); ctx.arc(30 + Math.cos(a) * 12, 34 + Math.sin(a) * 12, 2.2, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = "#fff"; ctx.font = "800 28px Arial, sans-serif"; ctx.textAlign = "center";
      ctx.fillText("I", 30, 88);
      ctx.fillStyle = "#f5d142"; ctx.font = "700 18px Arial, sans-serif"; ctx.fillText("VR", 482, 42);
      ctx.fillStyle = "#fff"; ctx.font = "700 18px Arial, sans-serif"; ctx.fillText("26", 482, 84);
      // Bold crisp registration
      ctx.fillStyle = "#14181a";
      ctx.font = "900 66px 'Arial Narrow', Arial, sans-serif";
      ctx.fillText(text, 256, 80);
      return uploadCanvasTex(c, false, false, true);
    }

    const roadMaps = createAlpineRoadMaps();
    const rockTex = createRockTex();
    const barkTex = createBarkTex();
    const foliageTex = createFoliageTex();
    const signTex = createWarningSignTex();
    const plateTex = createPlateTex("VR 518 CS");
    const plateTex20 = createPlateTex("2.0 TURBO");

    // ==================== MESH BUILDER ====================
    class MB {
      constructor() { this.pos=[]; this.nrm=[]; this.uv=[]; this.col=[]; this.mat=[]; this.idx=[]; }
      v(x,y,z,nx,ny,nz,u,vv,r,g,b,a,m) {
        const i = this.pos.length / 3;
        this.pos.push(x,y,z); this.nrm.push(nx,ny,nz); this.uv.push(u,vv);
        this.col.push(r,g,b,a); this.mat.push(m);
        return i;
      }
      q(p0,p1,p2,p3,c,m,u0=[0,0],u1=[1,0],u2=[1,1],u3=[0,1],cn=null) {
        let nx,ny,nz;
        if (cn) { [nx,ny,nz] = cn; }
        else {
          const ux=p1[0]-p0[0], uy=p1[1]-p0[1], uz=p1[2]-p0[2];
          const vx=p2[0]-p0[0], vy=p2[1]-p0[1], vz=p2[2]-p0[2];
          nx=uy*vz-uz*vy; ny=uz*vx-ux*vz; nz=ux*vy-uy*vx;
          const l=Math.hypot(nx,ny,nz)||1; nx/=l; ny/=l; nz/=l;
        }
        const [r,g,b,a=1] = c;
        const i0=this.v(p0[0],p0[1],p0[2],nx,ny,nz,u0[0],u0[1],r,g,b,a,m);
        const i1=this.v(p1[0],p1[1],p1[2],nx,ny,nz,u1[0],u1[1],r,g,b,a,m);
        const i2=this.v(p2[0],p2[1],p2[2],nx,ny,nz,u2[0],u2[1],r,g,b,a,m);
        const i3=this.v(p3[0],p3[1],p3[2],nx,ny,nz,u3[0],u3[1],r,g,b,a,m);
        this.idx.push(i0,i1,i2,i0,i2,i3);
      }
      box(cx,cy,cz,sx,sy,sz,c,m) {
        const hx=sx/2,hy=sy/2,hz=sz/2,x0=cx-hx,x1=cx+hx,y0=cy-hy,y1=cy+hy,z0=cz-hz,z1=cz+hz;
        this.q([x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1],c,m,[0,0],[1,0],[1,1],[0,1],[0,0,1]);
        this.q([x1,y0,z0],[x0,y0,z0],[x0,y1,z0],[x1,y1,z0],c,m,[0,0],[1,0],[1,1],[0,1],[0,0,-1]);
        this.q([x1,y0,z1],[x1,y0,z0],[x1,y1,z0],[x1,y1,z1],c,m,[0,0],[1,0],[1,1],[0,1],[1,0,0]);
        this.q([x0,y0,z0],[x0,y0,z1],[x0,y1,z1],[x0,y1,z0],c,m,[0,0],[1,0],[1,1],[0,1],[-1,0,0]);
        this.q([x0,y1,z1],[x1,y1,z1],[x1,y1,z0],[x0,y1,z0],c,m,[0,0],[1,0],[1,1],[0,1],[0,1,0]);
        this.q([x0,y0,z0],[x1,y0,z0],[x1,y0,z1],[x0,y0,z1],c,m,[0,0],[1,0],[1,1],[0,1],[0,-1,0]);
      }
      cylX(cx,cy,cz,r,w,segs,c,m,cc=null,cm=null) {
        const x0=cx-w/2, x1=cx+w/2;
        for (let i=0;i<segs;i++) {
          const a0=i/segs*Math.PI*2, a1=(i+1)/segs*Math.PI*2;
          const c0=Math.cos(a0), s0=Math.sin(a0), c1=Math.cos(a1), s1=Math.sin(a1);
          const ny=(c0+c1)*0.5, nz=(s0+s1)*0.5, nl=Math.hypot(ny,nz)||1;
          this.q([x0,cy+c0*r,cz+s0*r],[x1,cy+c0*r,cz+s0*r],[x1,cy+c1*r,cz+s1*r],[x0,cy+c1*r,cz+s1*r],c,m,[0,0],[1,0],[1,1],[0,1],[0,ny/nl,nz/nl]);
        }
        const kc=cc||c, km=cm!==null?cm:m, [cr,cg,cb,ca=1]=kc;
        const cL=this.v(x0,cy,cz,-1,0,0,0,0,cr,cg,cb,ca,km), cR=this.v(x1,cy,cz,1,0,0,0,0,cr,cg,cb,ca,km);
        for (let i=0;i<segs;i++) {
          const a0=i/segs*Math.PI*2, a1=(i+1)/segs*Math.PI*2;
          const y0=cy+Math.cos(a0)*r,z0=cz+Math.sin(a0)*r,y1=cy+Math.cos(a1)*r,z1=cz+Math.sin(a1)*r;
          this.idx.push(cL,this.v(x0,y0,z0,-1,0,0,0,0,cr,cg,cb,ca,km),this.v(x0,y1,z1,-1,0,0,0,0,cr,cg,cb,ca,km));
          this.idx.push(cR,this.v(x1,y1,z1,1,0,0,0,0,cr,cg,cb,ca,km),this.v(x1,y0,z0,1,0,0,0,0,cr,cg,cb,ca,km));
        }
      }
      // Curved tapered tube (organic tree trunks & branches)
      tube(pts, radii, segs, c, m) {
        const rings = [];
        for (let k=0; k<pts.length; k++) {
          const p = pts[k], r = radii[k];
          const ring = [];
          for (let i=0; i<=segs; i++) {
            const a = (i/segs)*Math.PI*2;
            const vx = p[0] + Math.cos(a)*r;
            const vz = p[2] + Math.sin(a)*r;
            ring.push(this.v(vx, p[1], vz, Math.cos(a), 0.12, Math.sin(a), i/segs, k*0.8, c[0],c[1],c[2],c[3]??1, m));
          }
          rings.push(ring);
        }
        for (let k=0; k<rings.length-1; k++) {
          for (let i=0; i<segs; i++) {
            const a=rings[k][i], b=rings[k][i+1], cc=rings[k+1][i+1], d=rings[k+1][i];
            this.idx.push(a,b,cc, a,cc,d);
          }
        }
      }
      // Smooth Catmull-Rom surface loft (car bodywork!)
      loft(stations, c, m, smoothCaps = true) {
        const nR = stations[0].pts.length, nS = stations.length, base = this.pos.length/3;
        const vs = [];
        for (let s=0; s<nS; s++) for (let r=0; r<nR; r++) vs.push([stations[s].pts[r][0], stations[s].pts[r][1], stations[s].z]);
        const acc = vs.map(()=>[0,0,0]), qs = [];
        for (let s=0; s<nS-1; s++) for (let r=0; r<nR; r++) {
          const rn=(r+1)%nR, i0=s*nR+r, i1=(s+1)*nR+r, i2=(s+1)*nR+rn, i3=s*nR+rn;
          const p0=vs[i0], p1=vs[i1], p2=vs[i2];
          const ux=p1[0]-p0[0], uy=p1[1]-p0[1], uz=p1[2]-p0[2];
          const vx=p2[0]-p0[0], vy=p2[1]-p0[1], vz=p2[2]-p0[2];
          const nx=vy*uz-vz*uy, ny=vz*ux-vx*uz, nz=vx*uy-vy*ux;
          for (const k of [i0,i1,i2,i3]) { acc[k][0]+=nx; acc[k][1]+=ny; acc[k][2]+=nz; }
          qs.push([i0,i1,i2,i3]);
        }
        const [cr,cg,cb,ca=1] = c;
        for (let i=0; i<vs.length; i++) {
          let [nx,ny,nz] = acc[i];
          const l=Math.hypot(nx,ny,nz)||1;
          this.v(vs[i][0],vs[i][1],vs[i][2],nx/l,ny/l,nz/l,0,0,cr,cg,cb,ca,m);
        }
        for (const [i0,i1,i2,i3] of qs) this.idx.push(base+i0, base+i1, base+i2, base+i0, base+i2, base+i3);
        if (smoothCaps) {
          const st0 = stations[0];
          const fc = this.v(0, st0.cy, st0.z - 0.03, 0, 0, -1, 0, 0, cr,cg,cb,ca, m);
          for (let r=0; r<nR; r++) {
            const rn=(r+1)%nR, p0=st0.pts[r], p1=st0.pts[rn];
            this.idx.push(fc, this.v(p1[0],p1[1],st0.z,0,0,-1,0,0,cr,cg,cb,ca,m), this.v(p0[0],p0[1],st0.z,0,0,-1,0,0,cr,cg,cb,ca,m));
          }
          const lt = stations[nS-1];
          const rc = this.v(0, lt.cy, lt.z + 0.03, 0, 0, 1, 0, 0, cr,cg,cb,ca, m);
          for (let r=0; r<nR; r++) {
            const rn=(r+1)%nR, p0=lt.pts[r], p1=lt.pts[rn];
            this.idx.push(rc, this.v(p0[0],p0[1],lt.z,0,0,1,0,0,cr,cg,cb,ca,m), this.v(p1[0],p1[1],lt.z,0,0,1,0,0,cr,cg,cb,ca,m));
          }
        }
      }
      // Crossed curved foliage cluster card (organic alpha-cutout canopy!)
      leafCluster(cx, cy, cz, rx, ry, rz, yaw, c) {
        const planes = [
          [0, 0.25], [Math.PI * 0.38, -0.22], [Math.PI * 0.72, 0.18], [Math.PI * 0.5, 1.05]
        ];
        for (const [ya, tilt] of planes) {
          const a = yaw + ya;
          const ca = Math.cos(a), sa = Math.sin(a);
          const ct = Math.cos(tilt), st = Math.sin(tilt);
          // Normal tilted slightly upward for lush wrap lighting
          const nx = -sa * 0.45, ny = 0.78, nz = ca * 0.45;
          const nl = Math.hypot(nx,ny,nz)||1;
          const hw = rx, hh = ry;
          const dx = ca * hw, dz = sa * hw;
          const ty = ct * hh, tzOff = st * rz * 0.45;
          const p0 = [cx - dx, cy - ty, cz - dz - tzOff];
          const p1 = [cx + dx, cy - ty, cz + dz - tzOff];
          const p2 = [cx + dx, cy + ty, cz + dz + tzOff];
          const p3 = [cx - dx, cy + ty, cz - dz + tzOff];
          this.q(p0, p1, p2, p3, c, 10, [0,1], [1,1], [1,0], [0,0], [nx/nl, ny/nl, nz/nl]);
          // Backface for solid volumetric feel from any angle
          this.q(p1, p0, p3, p2, c, 10, [1,1], [0,1], [0,0], [1,0], [nx/nl, ny/nl, nz/nl]);
        }
      }
      up() {
        const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
        const buf = (loc, data, size) => {
          const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
          gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
        };
        buf(0, this.pos, 3); buf(1, this.nrm, 3); buf(2, this.uv, 2); buf(3, this.col, 4); buf(4, this.mat, 1);
        const ebo = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
        const u32 = this.pos.length / 3 > 65535;
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, u32 ? new Uint32Array(this.idx) : new Uint16Array(this.idx), gl.STATIC_DRAW);
        gl.bindVertexArray(null);
        return { vao, count: this.idx.length, type: u32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT };
      }
    }

    function drawMesh(mesh, model, useCurve = true, em = 1.0) {
      gl.uniformMatrix4fv(U.uModel, false, model);
      gl.uniform1f(U.uUseCurve, useCurve ? 1.0 : 0.0);
      gl.uniform1f(U.uEmissive, em);
      gl.bindVertexArray(mesh.vao);
      gl.drawElements(gl.TRIANGLES, mesh.count, mesh.type, 0);
    }

    // ==================== SCULPTED HIGH-DETAIL CHANGAN UNI-V / PASSO SERA ====================
    const PAINT_MARKER = [0.5, 0.5, 0.5, 1.0];

    // Smoothly interpolate loft stations with Catmull-Rom spline for silky Porsche/UNI-V rear haunches!
    function catmullRomStations(keys, subdiv = 2) {
      const out = [];
      const cr = (p0, p1, p2, p3, t) => {
        const t2 = t * t, t3 = t2 * t;
        return 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
      };
      for (let i = 0; i < keys.length - 1; i++) {
        const k0 = keys[Math.max(0, i - 1)];
        const k1 = keys[i];
        const k2 = keys[i + 1];
        const k3 = keys[Math.min(keys.length - 1, i + 2)];
        for (let s = 0; s < subdiv; s++) {
          const t = s / subdiv;
          const pts = k1.pts.map((_, pi) => [
            cr(k0.pts[pi][0], k1.pts[pi][0], k2.pts[pi][0], k3.pts[pi][0], t),
            cr(k0.pts[pi][1], k1.pts[pi][1], k2.pts[pi][1], k3.pts[pi][1], t)
          ]);
          out.push({ z: lerp(k1.z, k2.z, t), cy: lerp(k1.cy, k2.cy, t), pts });
        }
      }
      out.push(keys[keys.length - 1]);
      return out;
    }

    function buildSculptedCarBody() {
      const m = new MB();
      // 16-point rounded fastback cross section (bottom -> rocker -> flared wheel arch -> shoulder -> roof arch -> crown -> mirror)
      const sec = (z, wB, yB, wL, yL, wM, yM, wS, yS, wT, yT, yCrown, cy) => ({
        z, cy,
        pts: [
          [0, yB],
          [wB, yB + 0.015],
          [wL, yL],
          [wM, yM],
          [wS, yS],
          [wT, yT],
          [wT * 0.56, yCrown - 0.012],
          [0, yCrown],
          [-wT * 0.56, yCrown - 0.012],
          [-wT, yT],
          [-wS, yS],
          [-wM, yM],
          [-wL, yL],
          [-wB, yB + 0.015]
        ]
      });

      const keyStations = [
        // Sharp low aggressive nose
        sec(-2.30, 0.58, 0.21, 0.72, 0.30, 0.77, 0.44, 0.71, 0.58, 0.54, 0.65, 0.68, 0.44),
        sec(-1.98, 0.80, 0.19, 0.90, 0.30, 0.95, 0.48, 0.89, 0.68, 0.72, 0.76, 0.80, 0.50),
        // Front fender flare
        sec(-1.42, 0.82, 0.19, 0.94, 0.32, 0.99, 0.52, 0.92, 0.77, 0.77, 0.84, 0.87, 0.52),
        // Waistline / A-pillar base
        sec(-0.78, 0.80, 0.19, 0.90, 0.31, 0.93, 0.53, 0.89, 0.83, 0.76, 0.89, 0.91, 0.54),
        // Swept A-pillar up to sleek roofline
        sec(-0.18, 0.81, 0.19, 0.90, 0.31, 0.93, 0.54, 0.88, 0.89, 0.60, 1.29, 1.33, 0.68),
        // Roof apex
        sec( 0.42, 0.82, 0.19, 0.92, 0.31, 0.96, 0.55, 0.91, 0.92, 0.58, 1.30, 1.34, 0.68),
        // Wide muscular Passo Sera rear haunches flaring boldly outward!
        sec( 1.02, 0.84, 0.20, 0.96, 0.33, 1.03, 0.57, 0.98, 0.94, 0.62, 1.15, 1.18, 0.66),
        sec( 1.48, 0.85, 0.20, 0.98, 0.34, 1.05, 0.58, 0.99, 0.93, 0.68, 0.99, 1.01, 0.63),
        // Smooth sculpted tapering rear tail
        sec( 1.98, 0.81, 0.22, 0.93, 0.36, 0.98, 0.57, 0.91, 0.88, 0.70, 0.92, 0.93, 0.60),
        sec( 2.24, 0.74, 0.26, 0.86, 0.39, 0.90, 0.57, 0.83, 0.82, 0.65, 0.86, 0.87, 0.58),
        sec( 2.32, 0.68, 0.28, 0.78, 0.41, 0.82, 0.56, 0.75, 0.78, 0.58, 0.81, 0.82, 0.56),
      ];

      m.loft(catmullRomStations(keyStations, 2), PAINT_MARKER, 0, true);

      // Flush dark smoked panoramic roof + swept fastback rear glass
      m.q([-0.58, 1.305, -0.15], [0.58, 1.305, -0.15], [0.56, 1.315, 0.42], [-0.56, 1.315, 0.42], [0.03,0.05,0.06,1], 2, [0,0],[1,0],[1,1],[0,1], [0,1,0]);
      // Curved tinted windshield (front)
      m.q([-0.72, 0.89, -0.78], [0.72, 0.89, -0.78], [0.58, 1.30, -0.15], [-0.58, 1.30, -0.15], [0.03,0.05,0.06,1], 2, [0,0],[1,0],[1,1],[0,1], [0, 0.84, -0.54]);
      // Iconic Passo Sera wide fastback curved rear windshield (2 panels for sleek curve!)
      m.q([-0.56, 1.31, 0.42], [0.56, 1.31, 0.42], [0.60, 1.15, 1.06], [-0.60, 1.15, 1.06], [0.03,0.05,0.06,1], 2, [0,0],[1,0],[1,1],[0,1], [0, 0.94, 0.34]);
      m.q([-0.60, 1.15, 1.06], [0.60, 1.15, 1.06], [0.56, 0.98, 1.62], [-0.56, 0.98, 1.62], [0.03,0.05,0.06,1], 2, [0,0],[1,0],[1,1],[0,1], [0, 0.92, 0.38]);

      // Dark gloss window surround bezel framing the rear glass
      for (const sd of [-1, 1]) {
        m.box(sd * 0.60, 1.14, 1.02, 0.045, 0.04, 1.24, [0.02, 0.025, 0.03, 1], 1);
      }

      // Recessed rear decklid engine cooling / louvered vents right behind rear window (signature GT look!)
      m.box(0, 0.975, 1.76, 1.06, 0.028, 0.30, [0.015, 0.018, 0.02, 1], 4);
      for (let i = -3; i <= 3; i++) {
        m.box(i * 0.125, 0.99, 1.76, 0.026, 0.02, 0.28, [0.04, 0.045, 0.05, 1], 1);
      }

      // Side windows + gloss black side mirrors + side skirts
      for (const sd of [-1, 1]) {
        const xb = sd * 0.895, xr = sd * 0.61;
        const sN = [sd * 0.78, 0.62, 0.0];
        if (sd > 0) {
          m.q([xb, 0.90, -0.68], [xb, 0.94, 0.92], [xr, 1.28, 0.44], [xr, 1.28, -0.14], [0.03,0.05,0.06,1], 2, [0,0],[1,0],[1,1],[0,1], sN);
          m.q([xb, 0.94, 0.92], [sd * 0.86, 0.95, 1.48], [sd * 0.60, 1.12, 1.10], [xr, 1.28, 0.44], [0.03,0.05,0.06,1], 2, [0,0],[1,0],[1,1],[0,1], sN);
        } else {
          m.q([xr, 1.28, -0.14], [xr, 1.28, 0.44], [xb, 0.94, 0.92], [xb, 0.90, -0.68], [0.03,0.05,0.06,1], 2, [0,0],[1,0],[1,1],[0,1], sN);
          m.q([xr, 1.28, 0.44], [sd * 0.60, 1.12, 1.10], [sd * 0.86, 0.95, 1.48], [xb, 0.94, 0.92], [0.03,0.05,0.06,1], 2, [0,0],[1,0],[1,1],[0,1], sN);
        }
        // Sculpted aero wing mirror
        m.box(sd * 0.99, 0.92, -0.58, 0.20, 0.075, 0.18, [0.04, 0.045, 0.05, 0.5], 1);
        m.box(sd * 0.92, 0.90, -0.56, 0.10, 0.05, 0.09, [0.03, 0.03, 0.035, 1], 1);
        // Carbon side skirt blade
        m.box(sd * 0.92, 0.19, 0.0, 0.10, 0.055, 2.24, [0.04, 0.045, 0.05, 0.45], 1);
      }

      // Roof shark-fin antenna
      m.box(0, 1.36, 0.18, 0.038, 0.065, 0.18, [0.03, 0.035, 0.04, 1], 1);

      // Front borderless V-mesh grille & splitter
      m.box(0, 0.40, -2.31, 1.14, 0.28, 0.06, [0.02, 0.02, 0.025, 1], 4);
      m.box(0, 0.19, -2.29, 1.56, 0.04, 0.24, [0.04, 0.045, 0.05, 0.45], 1);

      // Rear sculpted carbon-fiber diffuser apron
      m.box(0, 0.26, 2.26, 1.58, 0.21, 0.22, [0.035, 0.04, 0.045, 0.45], 1);
      for (const fx of [-0.42, -0.26, -0.10, 0.10, 0.26, 0.42]) {
        m.box(fx, 0.24, 2.365, 0.028, 0.16, 0.11, [0.05, 0.055, 0.065, 0.45], 1);
      }

      // Dual wide GT sculpted brushed-titanium exhaust tips with dark hollow bores
      for (const ex of [-0.56, 0.56]) {
        m.box(ex, 0.26, 2.32, 0.24, 0.098, 0.18, [0.76, 0.80, 0.84, 0.9], 3);
        m.box(ex, 0.26, 2.385, 0.185, 0.068, 0.08, [0.01, 0.01, 0.012, 1], 4);
      }

      // Recessed dark acrylic channel behind continuous LED taillight bar
      m.box(0, 0.72, 2.295, 1.72, 0.062, 0.09, [0.02, 0.02, 0.025, 1], 1);
      m.box(0, 0.72, 2.24, 1.84, 0.058, 0.16, [0.02, 0.02, 0.025, 1], 1);

      // Crisp European license plate ("VR 518 CS") mounted cleanly inside rear bumper recess!
      m.box(0, 0.47, 2.305, 0.54, 0.128, 0.04, [0.06, 0.065, 0.07, 1], 1);
      m.q([-0.26, 0.415, 2.328], [0.26, 0.415, 2.328], [0.26, 0.525, 2.328], [-0.26, 0.525, 2.328], [1,1,1,0.3], 8, [0,1],[1,1],[1,0],[0,0], [0,0,1]);

      // Dark wheel well arch liners tucked smoothly around all 4 wheels
      for (const [wx, wz] of [[-0.86, -1.42], [0.86, -1.42], [-0.88, 1.38], [0.88, 1.38]]) {
        m.cylX(wx * 0.80, 0.36, wz, 0.405, 0.38, 16, [0.01, 0.01, 0.015, 1], 4);
      }

      // Underbody dark floor plate
      m.box(0, 0.17, 0.0, 1.62, 0.04, 4.18, [0.01, 0.01, 0.012, 1], 4);

      return m.up();
    }

    function buildTaillights() {
      const m = new MB();
      // Razor-sharp curved continuous glowing red LED taillight bar wrapping across the muscular rear!
      const segs = 18;
      for (let i = 0; i < segs; i++) {
        const t0 = (i / segs) * 2 - 1;
        const t1 = ((i + 1) / segs) * 2 - 1;
        const x0 = t0 * 0.89, x1 = t1 * 0.89;
        const z0 = 2.338 - Math.pow(Math.abs(t0), 2.8) * 0.19;
        const z1 = 2.338 - Math.pow(Math.abs(t1), 2.8) * 0.19;
        const y0 = 0.722, h = 0.015 + Math.pow(Math.abs(t0), 2.5) * 0.014;
        m.q([x0, y0 - h, z0], [x1, y0 - h, z1], [x1, y0 + h, z1], [x0, y0 + h, z0], [1.0, 0.055, 0.032, 1], 5, [0,0],[1,0],[1,1],[0,1], [t0 * 0.45, 0, 1]);
      }
      // Subtle lower red rear bumper reflector strips
      for (const sd of [-1, 1]) {
        m.box(sd * 0.68, 0.36, 2.32, 0.24, 0.018, 0.03, [0.95, 0.06, 0.04, 1], 5);
      }
      // Front crisp LED headlights (visible in 360° orbit)
      for (const sd of [-1, 1]) {
        m.box(sd * 0.66, 0.56, -2.26, 0.30, 0.052, 0.08, [1.0, 0.96, 0.88, 1], 5);
      }
      return m.up();
    }

    function buildRearWing() {
      const m = new MB();
      // Sculpted aerodynamic ducktail/GT active spoiler with carbon weave top & sleek endplates
      const segs = 12;
      for (let i = 0; i < segs; i++) {
        const t0 = (i / segs) * 2 - 1, t1 = ((i + 1) / segs) * 2 - 1;
        const x0 = t0 * 0.64, x1 = t1 * 0.64;
        const drop0 = t0 * t0 * 0.025, drop1 = t1 * t1 * 0.025;
        const z0 = -t0 * t0 * 0.06, z1 = -t1 * t1 * 0.06;
        m.q([x0, 0.04 - drop0, -0.09 + z0], [x1, 0.04 - drop1, -0.09 + z1], [x1, 0.068 - drop1, 0.14 + z1], [x0, 0.068 - drop0, 0.14 + z0], [0.06, 0.065, 0.075, 0.45], 1, [0,0],[1,0],[1,1],[0,1], [0, 0.96, 0.25]);
        m.q([x1, 0.022 - drop1, -0.09 + z1], [x0, 0.022 - drop0, -0.09 + z0], [x0, 0.042 - drop0, 0.14 + z0], [x1, 0.042 - drop1, 0.14 + z1], [0.03, 0.035, 0.04, 0.45], 1, [0,0],[1,0],[1,1],[0,1], [0, -1, 0]);
        m.q([x0, 0.042 - drop0, 0.14 + z0], [x1, 0.042 - drop1, 0.14 + z1], [x1, 0.068 - drop1, 0.14 + z1], [x0, 0.068 - drop0, 0.14 + z0], [0.05, 0.055, 0.065, 0.45], 1, [0,0],[1,0],[1,1],[0,1], [0, 0, 1]);
      }
      // Subtle swan-neck struts & winglet endplates
      for (const sd of [-1, 1]) {
        m.box(sd * 0.645, 0.032, 0.01, 0.022, 0.072, 0.27, [0.05, 0.055, 0.065, 0.45], 1);
        m.box(sd * 0.36, -0.09, -0.01, 0.036, 0.24, 0.09, [0.08, 0.085, 0.09, 0.9], 3);
      }
      return m.up();
    }

    function buildWheel() {
      const m = new MB();
      // Wide Michelin-style low-profile sport tire
      m.cylX(0, 0, 0, 0.345, 0.285, 28, [0.032, 0.034, 0.038, 1], 4, [0.055, 0.058, 0.062, 1], 4);
      // Inner dark wheel barrel
      m.cylX(0, 0, 0, 0.242, 0.255, 22, [0.09, 0.095, 0.105, 1], 1);
      // Brushed alloy outer rim lip
      m.cylX(0, 0, 0, 0.252, 0.288, 24, [0.76, 0.80, 0.84, 0.9], 3, [0.06, 0.065, 0.07, 1], 1);
      // Cross-drilled metallic brake rotor
      m.cylX(0, 0, 0, 0.198, 0.20, 20, [0.58, 0.61, 0.65, 0.5], 3);
      // Forged 10-Y-spoke wheel face
      for (let i = 0; i < 5; i++) {
        const base = (i / 5) * Math.PI * 2;
        for (const off of [-0.15, 0.15]) {
          const a = base + off;
          const cy = Math.cos(a) * 0.132, cz = Math.sin(a) * 0.132;
          m.box(0.144, cy, cz, 0.022, 0.028, 0.21, [0.82, 0.86, 0.90, 0.9], 3);
          m.box(-0.144, cy, cz, 0.022, 0.028, 0.21, [0.82, 0.86, 0.90, 0.9], 3);
        }
      }
      // Center hub cap
      m.cylX(0, 0, 0, 0.058, 0.305, 12, [0.16, 0.17, 0.19, 1], 1);
      // Bright painted Brembo-style performance brake caliper
      m.box(0, 0.12, -0.155, 0.22, 0.115, 0.095, [0.92, 0.16, 0.10, 0.9], 3);
      return m.up();
    }

    // ==================== ALPINE PASS ROAD, 3D W-BEAM GUARDRAILS, CLIFFS & LAKE ====================
    function buildMountainRoad() {
      const m = new MB();
      const segs = 128, zN = 28, zF = -290, hw = 5.8, ow = -19.6;
      for (let i = 0; i < segs; i++) {
        const z0 = lerp(zN, zF, i / segs), z1 = lerp(zN, zF, (i + 1) / segs);
        const v0 = z0 * 0.075, v1 = z1 * 0.075;

        // Wet reflective alpine asphalt (mat 6)
        m.q([-hw, 0, z0], [hw, 0, z0], [hw, 0, z1], [-hw, 0, z1], [0.22, 0.23, 0.23, 1], 6, [0,v0],[1,v0],[1,v1],[0,v1], [0,1,0]);

        // Weathered concrete curbs / gravel drainage shoulders
        m.q([-8.0, 0.02, z0], [-hw, 0.005, z0], [-hw, 0.005, z1], [-8.0, 0.02, z1], [0.25, 0.24, 0.20, 0.72], 7, [0,0],[1,0],[1,1],[0,1], [0,1,0]);
        m.q([hw, 0.005, z0], [hw + 3.0, 0.08, z0], [hw + 3.0, 0.08, z1], [hw, 0.005, z1], [0.22, 0.21, 0.18, 0.72], 7, [0,0],[1,0],[1,1],[0,1], [0,1,0]);

        // Встречная проезжая часть
        m.q([ow, 0, z0], [-8.0, 0, z0], [-8.0, 0, z1], [ow, 0, z1], [0.22, 0.23, 0.23, 1], 6, [0,v0],[1,v0],[1,v1],[0,v1], [0,1,0]);
        m.q([ow - 1.3, 0.05, z0], [ow, 0.005, z0], [ow, 0.005, z1], [ow - 1.3, 0.05, z1], [0.25, 0.24, 0.20, 0.72], 7, [0,0],[1,0],[1,1],[0,1], [0,1,0]);
        // Бетонный разделитель
        m.box(-6.9, 0.42, (z0 + z1) / 2, 0.34, 0.84, z0 - z1, [0.55, 0.55, 0.52, 0.7], 7);
        // Left drop-off slope to reflective alpine lake
        m.q([ow - 1.3, 0.05, z0], [ow - 9, -3.2, z0], [ow - 9, -3.2, z1], [ow - 1.3, 0.05, z1], [0.16, 0.20, 0.13, 0.98], 7, [0,0],[1,0],[1,1],[0,1], [-0.41, 0.91, 0]);
        // Expansive reflective misty mountain lake on left (mat 9)
        m.q([-150, -3.1, z0], [ow - 8.3, -3.1, z0], [ow - 8.3, -3.1, z1], [-150, -3.1, z1], [0.07, 0.12, 0.13, 1], 9, [0,0],[1,0],[1,1],[0,1], [0,1,0]);

        // Right steep stratified mossy cliff slope
        const cliffJ = Math.sin(i * 0.72) * 0.55 + Math.cos(i * 1.4) * 0.35;
        m.q([hw + 3.0, 0.08, z0], [hw + 11.0 + cliffJ, 4.6, z0], [hw + 11.0 + Math.sin((i+1)*0.72)*0.55, 4.6, z1], [hw + 3.0, 0.08, z1], [0.26, 0.26, 0.22, 0.98], 7);
        m.q([hw + 11.0 + cliffJ, 4.6, z0], [hw + 26.0, 14.5, z0], [hw + 26.0, 14.5, z1], [hw + 11.0 + Math.sin((i+1)*0.72)*0.55, 4.6, z1], [0.20, 0.23, 0.16, 0.98], 7);

        // True 3D corrugated W-beam galvanized steel guardrails on BOTH shoulders (mat 11)
        for (const s of [-1, 1]) {
          const rx = s > 0 ? hw + 0.5 : ow - 0.6;
          const inN = [-s, 0.12, 0];
          // Lower crest, valley, upper crest catching golden sunrise streaks!
          m.q([rx, 0.43, z0], [rx, 0.43, z1], [rx - s*0.07, 0.52, z1], [rx - s*0.07, 0.52, z0], [0.64, 0.66, 0.68, 1], 11, [0,0],[1,0],[1,1],[0,1], [-s, -0.35, 0]);
          m.q([rx - s*0.07, 0.52, z0], [rx - s*0.07, 0.52, z1], [rx, 0.60, z1], [rx, 0.60, z0], [0.50, 0.52, 0.54, 1], 11, [0,0],[1,0],[1,1],[0,1], [-s, 0.35, 0]);
          m.q([rx, 0.60, z0], [rx, 0.60, z1], [rx - s*0.07, 0.69, z1], [rx - s*0.07, 0.69, z0], [0.68, 0.70, 0.72, 1], 11, [0,0],[1,0],[1,1],[0,1], [-s, -0.25, 0]);
          m.q([rx - s*0.07, 0.69, z0], [rx - s*0.07, 0.69, z1], [rx + s*0.02, 0.74, z1], [rx + s*0.02, 0.74, z0], [0.72, 0.74, 0.76, 1], 11, [0,0],[1,0],[1,1],[0,1], [-s*0.5, 0.85, 0]);
        }
      }
      return m.up();
    }

    // Steel H-post supporting the W-beam guardrail + orange reflector tab
    function buildGuardrailPost() {
      const m = new MB();
      m.box(0, 0.36, 0, 0.08, 0.74, 0.11, [0.34, 0.35, 0.36, 0.7], 7);
      return m.up();
    }

    // Lush arching alpine deciduous/beech canopy tree (NO cubes — organic curved trunk + alpha-cutout foliage cards!)
    function buildCanopyTree(seed = 1) {
      const m = new MB();
      const rand = makeRNG(seed * 7919);
      const lean = (rand() - 0.5) * 1.4;
      // Gnarled curved main trunk (mat 7 with bark alpha 0.90)
      m.tube(
        [[0, -0.3, 0], [lean * 0.25, 2.2, 0.1], [lean * 0.65, 5.2, -0.2], [lean * 1.1, 8.6, 0.15]],
        [0.40, 0.29, 0.21, 0.11], 7, [0.36, 0.28, 0.22, 0.90], 7
      );
      // Secondary arching bough reaching gracefully over the pass
      m.tube(
        [[lean * 0.5, 4.4, -0.1], [lean * 1.1 - 1.9, 6.4, 0.3], [lean * 1.3 - 3.9, 7.9, 0.5]],
        [0.17, 0.11, 0.05], 6, [0.34, 0.26, 0.20, 0.90], 7
      );
      // Rich layered organic leaf canopy clusters
      const palette = [
        [0.62, 0.72, 0.44, 1],
        [0.74, 0.80, 0.48, 1],
        [0.52, 0.66, 0.40, 1],
        [0.86, 0.84, 0.46, 1],
      ];
      const clusters = [
        [lean * 1.1 - 3.6, 8.1, 0.4, 3.0, 2.3, 2.8],
        [lean * 1.1 - 1.4, 9.4, -0.4, 3.5, 2.7, 3.1],
        [lean * 0.8 + 0.8, 8.9, 0.6, 3.3, 2.5, 3.0],
        [lean * 1.0, 11.4, 0.0, 3.6, 2.8, 3.2],
        [lean * 0.4 - 0.9, 6.3, 1.0, 2.6, 2.0, 2.4],
        [lean * 0.6 + 1.2, 6.8, -1.1, 2.7, 2.0, 2.5],
      ];
      for (const [cx, cy, cz, rx, ry, rz] of clusters) {
        m.leafCluster(cx, cy, cz, rx, ry, rz, rand() * Math.PI, palette[Math.floor(rand() * palette.length)]);
      }
      return m.up();
    }

    // Tall Alpine Spruce / Conifer using tapered bark trunk + tiered organic alpha-cutout frond cards
    function buildPineTree() {
      const m = new MB();
      const rand = makeRNG(31337);
      m.tube([[0, -0.3, 0], [0.06, 4.5, 0.05], [-0.04, 11.5, 0]], [0.34, 0.22, 0.06], 7, [0.32, 0.24, 0.18, 0.90], 7);
      for (let tier = 0; tier < 6; tier++) {
        const y = 3.2 + tier * 1.65;
        const rad = lerp(2.9, 0.95, tier / 5);
        const shade = lerp(0.54, 0.86, tier / 5);
        m.leafCluster(
          (rand() - 0.5) * 0.35, y, (rand() - 0.5) * 0.35,
          rad, rad * 0.72, rad, tier * 0.85,
          [0.44 * shade, 0.64 * shade, 0.38 * shade, 1]
        );
      }
      return m.up();
    }

    // Sculpted displaced granite cliff boulder (NO boxes!)
    function buildCliffBoulder(seed = 1) {
      const m = new MB();
      const rings = 6, segs = 10;
      const verts = [];
      for (let r = 0; r <= rings; r++) {
        const v = r / rings;
        const phi = v * Math.PI;
        for (let s = 0; s < segs; s++) {
          const theta = (s / segs) * Math.PI * 2;
          const n = Math.sin(theta * 3.0 + seed * 1.7) * 0.24 + Math.cos(phi * 4.0 + theta * 2.0 + seed) * 0.28 + Math.sin(phi * 6.0 - theta * 5.0) * 0.12;
          const rad = (1.0 + n) * Math.sin(phi);
          const x = Math.cos(theta) * rad * 2.2;
          const y = Math.cos(phi) * 2.4 * (1.0 + n * 0.3) + 1.8;
          const z = Math.sin(theta) * rad * 2.6;
          verts.push([x, Math.max(-0.4, y), z]);
        }
      }
      const base = m.pos.length / 3;
      const acc = verts.map(() => [0,0,0]);
      const tris = [];
      for (let r = 0; r < rings; r++) {
        for (let s = 0; s < segs; s++) {
          const sn = (s + 1) % segs;
          const i0 = r * segs + s, i1 = (r + 1) * segs + s, i2 = (r + 1) * segs + sn, i3 = r * segs + sn;
          const p0=verts[i0], p1=verts[i1], p2=verts[i2];
          const nx=(p2[1]-p0[1])*(p1[2]-p0[2])-(p2[2]-p0[2])*(p1[1]-p0[1]);
          const ny=(p2[2]-p0[2])*(p1[0]-p0[0])-(p2[0]-p0[0])*(p1[2]-p0[2]);
          const nz=(p2[0]-p0[0])*(p1[1]-p0[1])-(p2[1]-p0[1])*(p1[0]-p0[0]);
          for (const k of [i0,i1,i2,i3]) { acc[k][0]+=nx; acc[k][1]+=ny; acc[k][2]+=nz; }
          tris.push(i0,i1,i2, i0,i2,i3);
        }
      }
      for (let i = 0; i < verts.length; i++) {
        let [nx,ny,nz] = acc[i]; const l = Math.hypot(nx,ny,nz)||1;
        m.v(verts[i][0], verts[i][1], verts[i][2], nx/l, ny/l, nz/l, 0, 0, 0.36, 0.36, 0.32, 0.98, 7);
      }
      for (const id of tris) m.idx.push(base + id);
      return m.up();
    }

    function buildBollard() {
      const m = new MB();
      m.box(0, 0.44, 0, 0.13, 0.88, 0.08, [0.90, 0.90, 0.88, 0.7], 7);
      m.box(0, 0.68, 0.044, 0.125, 0.15, 0.018, [0.96, 0.14, 0.08, 1], 5);
      m.box(0, 0.68, -0.044, 0.125, 0.15, 0.018, [0.96, 0.96, 0.92, 1], 5);
      return m.up();
    }

    function buildWarningSign() {
      const m = new MB();
      m.tube([[0, 0, 0], [0, 2.35, 0]], [0.045, 0.04], 6, [0.50, 0.52, 0.55, 0.72], 7);
      // Thin dark metallic backing
      m.box(0, 2.48, 0.02, 0.94, 0.88, 0.03, [0.22, 0.24, 0.25, 0.72], 7);
      // Crisp European winding pass sign face
      m.q([-0.46, 2.06, 0.05], [0.46, 2.06, 0.05], [0.46, 2.90, 0.05], [-0.46, 2.90, 0.05], [1,1,1,0.9], 8, [0,1],[1,1],[1,0],[0,0], [0,0,1]);
      return m.up();
    }

    // Simple sleek European GT/Sedan Traffic car silhouette
    function buildTrafficCar() {
      const m = new MB();
      const sec = (z, wB, yB, wM, yM, wT, yT, cy) => ({
        z, cy, pts: [[0,yB],[wB,yB],[wM,yM],[wT,yT],[0,yT+0.02],[-wT,yT],[-wM,yM],[-wB,yB]]
      });
      m.loft([
        sec(-2.1, 0.72, 0.24, 0.82, 0.54, 0.66, 0.76, 0.50),
        sec(-1.1, 0.82, 0.24, 0.88, 0.58, 0.72, 0.90, 0.56),
        sec(-0.3, 0.82, 0.24, 0.88, 0.60, 0.62, 1.32, 0.72),
        sec( 0.9, 0.82, 0.24, 0.88, 0.60, 0.62, 1.30, 0.72),
        sec( 1.9, 0.78, 0.25, 0.84, 0.58, 0.66, 0.90, 0.58),
        sec( 2.1, 0.70, 0.28, 0.76, 0.55, 0.60, 0.82, 0.54)
      ], [0.58, 0.62, 0.65, 0.90], 0);
      m.box(0, 1.24, 0.30, 1.18, 0.06, 1.18, [0.03,0.04,0.05,1], 2);
      // Tail lights & headlights
      m.box(-0.56, 0.70, 2.11, 0.34, 0.08, 0.04, [1.0, 0.08, 0.04, 1], 5);
      m.box( 0.56, 0.70, 2.11, 0.34, 0.08, 0.04, [1.0, 0.08, 0.04, 1], 5);
      m.box(-0.56, 0.62, -2.11, 0.30, 0.08, 0.04, [1.0, 0.94, 0.80, 1], 5);
      m.box( 0.56, 0.62, -2.11, 0.30, 0.08, 0.04, [1.0, 0.94, 0.80, 1], 5);
      for (const [wx, wz] of [[-0.82,-1.32],[0.82,-1.32],[-0.82,1.32],[0.82,1.32]]) {
        m.cylX(wx, 0.33, wz, 0.32, 0.22, 12, [0.04,0.04,0.045,1], 4);
      }
      return m.up();
    }

    // Машины потока разных цветов и кузовов
    function buildVehicle(kind, col) {
      const m = new MB(), glass = [0.03,0.04,0.05,1], c = [...col, 0.9];
      const lights = (w, y, len) => {
        for (const x of [-w, w]) {
          m.box(x, y, len / 2 + 0.03, 0.32, 0.12, 0.05, [1.0, 0.08, 0.04, 1], 5);
          m.box(x, y, -len / 2 - 0.03, 0.32, 0.12, 0.05, [1.0, 0.94, 0.80, 1], 5);
        }
      };
      const wheels = (w, r, zs) => { for (const z of zs) for (const x of [-w, w]) {
        m.cylX(x, r, z, r, 0.28, 14, [0.04,0.04,0.045,1], 4);
        m.cylX(x + Math.sign(x) * 0.02, r, z, r * 0.6, 0.27, 10, [0.62,0.64,0.68,1], 3);
      } };
      const dark = [0.03,0.033,0.04,1];
      // бамперы, решётка, номера и зеркала
      const trim = (w, len, y, my, mz) => {
        for (const e of [-1, 1]) {
          m.box(0, y, e * len / 2, w, 0.2, 0.12, dark, 1);
          m.box(0, y + 0.02, e * (len / 2 + 0.07), 0.5, 0.12, 0.02, [0.85,0.86,0.84,1], 4);
          m.box(e * (w / 2 + 0.14), my, mz, 0.2, 0.14, 0.12, c, 0);
        }
        m.box(0, y + 0.22, -len / 2 - 0.02, w * 0.45, 0.16, 0.04, dark, 1);
      };
      if (kind === "truck") {
        m.box(0, 2.1, 1.0, 2.4, 2.5, 6.2, c, 0);
        m.box(0, 1.55, -3.2, 2.35, 2.1, 1.7, c, 0);
        m.box(0, 2.1, -4.07, 2.1, 0.75, 0.05, glass, 2);
        m.box(0, 0.75, 0, 1.9, 0.3, 8.0, [0.05,0.05,0.06,1], 4);
        lights(0.85, 0.85, 8.1); trim(2.3, 8.1, 0.6, 2.1, -3.9); wheels(1.05, 0.52, [-3.0, 1.8, 3.1]);
      } else if (kind === "bus") {
        m.box(0, 1.75, 0, 2.4, 2.7, 9.0, c, 0);
        m.box(0, 2.2, 0, 2.43, 0.85, 8.3, glass, 2);
        m.box(0, 2.1, -4.52, 2.15, 1.2, 0.04, glass, 2);
        lights(0.85, 0.8, 9.0); trim(2.3, 9.0, 0.55, 2.0, -4.4); wheels(1.08, 0.5, [-3.0, 2.9]);
      } else if (kind === "van") {
        m.box(0, 1.25, 0.35, 1.9, 1.65, 3.9, c, 0);
        m.box(0, 0.85, -1.95, 1.88, 0.85, 0.8, c, 0);
        m.box(0, 1.62, -1.62, 1.72, 0.66, 0.08, glass, 2);
        m.box(0, 1.65, -0.9, 1.93, 0.55, 1.0, glass, 2);
        lights(0.7, 0.85, 4.65); trim(1.86, 4.65, 0.45, 1.35, -1.5); wheels(0.9, 0.38, [-1.55, 1.5]);
      } else {
        const suv = kind === "suv", h = suv ? 0.2 : 0;
        const sec = (z, wB, wM, yM, wT, yT, cy) => ({ z, cy, pts: [[0,0.26],[wB,0.26],[wM,yM],[wT,yT],[0,yT+0.02],[-wT,yT],[-wM,yM],[-wB,0.26]] });
        m.loft([
          sec(-2.15, 0.72, 0.84, 0.56 + h, 0.66, 0.74 + h, 0.50),
          sec(-1.15, 0.84, 0.92, 0.66 + h, 0.76, 0.94 + h, 0.58),
          sec( 1.85, 0.84, 0.92, 0.68 + h, 0.76, 0.98 + h, 0.60),
          sec( 2.15, 0.74, 0.82, 0.60 + h, 0.66, 0.86 + h, 0.55)
        ], c, 0);
        const back = suv ? 1.85 : 1.15;
        m.box(0, 1.14 + h, (back - 0.7) / 2, 1.42, 0.44, back + 0.7, glass, 2);
        m.box(0, 1.39 + h, (back - 0.7) / 2, 1.38, 0.08, back + 0.5, c, 0);
        // стойки кузова и рейлинги внедорожника
        for (const x of [-0.72, 0.72]) {
          m.box(x, 1.14 + h, 0.2, 0.03, 0.44, 0.1, dark, 1);
          if (suv) m.box(x * 0.85, 1.67, 0.55, 0.06, 0.07, 1.9, dark, 1);
        }
        lights(0.56, 0.72 + h, 4.3); trim(1.6, 4.3, 0.4, 0.98 + h, -0.75); wheels(0.82, suv ? 0.4 : 0.34, [-1.35, 1.35]);
      }
      return m.up();
    }
    function buildLampPost() {
      const m = new MB(), st = [0.42,0.44,0.46,0.7];
      m.box(0, 4.0, 0, 0.18, 8.0, 0.18, st, 7);
      for (const sd of [-1, 1]) {
        m.box(sd * 1.0, 8.0, 0, 2.0, 0.12, 0.14, st, 7);
        m.box(sd * 2.0, 7.92, 0, 0.7, 0.14, 0.34, [1.0, 0.86, 0.55, 1], 5);
      }
      return m.up();
    }
    function buildGantry() {
      const m = new MB(), st = [0.45,0.47,0.5,0.7];
      for (const x of [-6.75, 8.2]) m.box(x, 3.4, 0, 0.3, 6.8, 0.3, st, 7);
      m.box(0.72, 6.8, 0, 15.3, 0.3, 0.3, st, 7);
      for (const x of [-2.4, 3.4]) {
        m.box(x, 6.3, 0.2, 4.8, 1.7, 0.1, [0.05,0.42,0.2,1], 5);
        m.box(x, 6.65, 0.27, 3.4, 0.22, 0.04, [0.9,0.92,0.9,1], 5);
        m.box(x - 0.5, 6.2, 0.27, 2.4, 0.16, 0.04, [0.9,0.92,0.9,1], 5);
        m.box(x + 1.6, 5.85, 0.27, 0.22, 0.5, 0.04, [0.95,0.8,0.15,1], 5);
      }
      return m.up();
    }
    const VEHICLES = [["sedan",[0.82,0.83,0.85]],["suv",[0.07,0.08,0.09]],["sedan",[0.62,0.04,0.04]],["truck",[0.8,0.8,0.76]],["suv",[0.88,0.9,0.92]],["van",[0.03,0.16,0.45]],["bus",[0.85,0.55,0.06]],["suv",[0.3,0.32,0.34]], ["sedan",[0.05,0.05,0.06]], ["suv",[0.45,0.05,0.04]], ["van",[0.86,0.87,0.88]], ["sedan",[0.75,0.48,0.04]], ["suv",[0.30,0.34,0.38]]];

    const meshes = {
      lamp: buildLampPost(),
      gantry: buildGantry(),
      vehicles: VEHICLES.map(v => buildVehicle(v[0], v[1])),
      body: buildSculptedCarBody(),
      taillights: buildTaillights(),
      wing: buildRearWing(),
      wheel: buildWheel(),
      road: buildMountainRoad(),
      post: buildGuardrailPost(),
      canopyA: buildCanopyTree(1),
      canopyB: buildCanopyTree(4),
      pine: buildPineTree(),
      rockA: buildCliffBoulder(1.2),
      rockB: buildCliffBoulder(3.9),
      bollard: buildBollard(),
      sign: buildWarningSign(),
      traffic: buildTrafficCar()
    };
    const fsVao = gl.createVertexArray();

    // ==================== REAL CHANGAN UNI-V 3D MODEL (196k tris, CC-BY-4.0 MattDoesBlender) ====================
    const realCar = { ready: false, body: null, wing: null, taillights: null, headlights: null, plate: null, wheels: {}, wingPivot: [0, 0.96, 2.08] };

    function buildRealPlateOverlay() {
      const m = new MB();
      m.q([-0.222, 0.452, 2.463], [0.222, 0.452, 2.463], [0.222, 0.566, 2.445], [-0.222, 0.566, 2.445], [1,1,1,0.3], 8, [0,1],[1,1],[1,0],[0,0], [0, 0.16, 0.987]);
      return m.up();
    }

    // хранение модели, чтобы выбирать файл только один раз
    function modelStore(save) {
      return new Promise(done => {
        try {
          const open = indexedDB.open("univ", 1);
          open.onupgradeneeded = () => open.result.createObjectStore("m");
          open.onerror = () => done(null);
          open.onsuccess = () => {
            const os = open.result.transaction("m", save ? "readwrite" : "readonly").objectStore("m");
            const q = save ? os.put(save, "univ") : os.get("univ");
            q.onsuccess = () => done(save ? null : q.result || null);
            q.onerror = () => done(null);
          };
        } catch (e) { done(null); }
      });
    }
    const modelBtn = document.createElement("label");
    modelBtn.textContent = "Загрузить 3D-модель UNI-V";
    modelBtn.style.cssText = "display:block;width:fit-content;margin:12px auto 0;padding:11px 20px;border-radius:30px;border:1px solid rgba(255,255,255,.35);color:#fff;font:600 14px system-ui;cursor:pointer";
    const modelInput = document.createElement("input");
    modelInput.type = "file"; modelInput.id = "model-file"; modelInput.style.display = "none";
    modelBtn.appendChild(modelInput);
    document.getElementById("btn-start").after(modelBtn);
    modelInput.addEventListener("change", async () => {
      const f = modelInput.files[0];
      if (!f) return;
      modelBtn.firstChild.textContent = "Загружаю модель…";
      await loadRealUniV(new Uint8Array(await f.arrayBuffer()));
      if (!realCar.ready) modelBtn.firstChild.textContent = "Не тот файл, выберите univ_model.bin";
    });

    async function loadRealUniV(given) {
      try {
        if (typeof DecompressionStream === "undefined") return;
        // модель берём из памяти телефона, из файла рядом с игрой или из выбранного файла
        let bytes = given || await modelStore();
        if (!bytes) { const r = await fetch("assets/univ_model.bin").catch(() => null); if (r && r.ok) bytes = new Uint8Array(await r.arrayBuffer()); }
        if (!bytes) return;
        const ds = new DecompressionStream("gzip");
        const stream = new Response(new Blob([bytes]).stream().pipeThrough(ds));
        const buf = await stream.arrayBuffer();
        const dv = new DataView(buf);
        const metaLen = dv.getUint32(0, true);
        const metaBytes = new Uint8Array(buf, 4, metaLen);
        const meta = JSON.parse(new TextDecoder().decode(metaBytes));
        let dataOff = 4 + metaLen;
        while (dataOff % 4 !== 0) dataOff++;

        const pal = meta.palette;
        realCar.wingPivot = meta.wingPivot || [0, 0.96, 2.08];

        const uploadPacked = (info) => {
          const nv = info.nv, ni = info.ni;
          const posQ = new Int16Array(buf, dataOff + info.po, nv * 3);
          const nrmQ = new Int8Array(buf, dataOff + info.no, nv * 3);
          const palI = new Uint8Array(buf, dataOff + info.lo, nv);
          const idxArr = info.u32
            ? new Uint32Array(buf, dataOff + info.io, ni)
            : new Uint16Array(buf, dataOff + info.io, ni);

          const invS = 1.0 / info.pscale;
          const pos = new Float32Array(nv * 3);
          const nrm = new Float32Array(nv * 3);
          const uv  = new Float32Array(nv * 2);
          const col = new Float32Array(nv * 4);
          const mat = new Float32Array(nv);

          for (let i = 0; i < nv; i++) {
            const p3 = i * 3;
            pos[p3]     = posQ[p3]     * invS;
            pos[p3 + 1] = posQ[p3 + 1] * invS;
            pos[p3 + 2] = posQ[p3 + 2] * invS;
            nrm[p3]     = nrmQ[p3]     / 127.0;
            nrm[p3 + 1] = nrmQ[p3 + 1] / 127.0;
            nrm[p3 + 2] = nrmQ[p3 + 2] / 127.0;
            const p = pal[palI[i]] || pal[0];
            const c4 = i * 4;
            col[c4] = p[0]; col[c4 + 1] = p[1]; col[c4 + 2] = p[2]; col[c4 + 3] = p[3];
            mat[i] = p[4];
          }

          const vao = gl.createVertexArray();
          gl.bindVertexArray(vao);
          const ab = (loc, arr, sz) => {
            const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
            gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
            gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, sz, gl.FLOAT, false, 0, 0);
          };
          ab(0, pos, 3); ab(1, nrm, 3); ab(2, uv, 2); ab(3, col, 4); ab(4, mat, 1);
          const ebo = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
          gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idxArr, gl.STATIC_DRAW);
          gl.bindVertexArray(null);
          return { vao, count: ni, type: info.u32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT };
        };

        realCar.body = uploadPacked(meta.parts.body);
        realCar.wing = uploadPacked(meta.parts.wing);
        realCar.taillights = uploadPacked(meta.parts.taillights);
        realCar.headlights = uploadPacked(meta.parts.headlights);
        realCar.plate = buildRealPlateOverlay();
        for (const wk of ["WHEEL_LR", "WHEEL_RR", "WHEEL_LF", "WHEEL_RF"]) {
          if (meta.parts[wk] && meta.wheels[wk]) {
            realCar.wheels[wk] = { mesh: uploadPacked(meta.parts[wk]), pos: meta.wheels[wk], front: wk.endsWith("F") };
          }
        }
        realCar.ready = true;
        if (given) modelStore(given);
        modelBtn.style.display = "none";
        if (typeof toast === "function") toast("Changan UNI-V 3D загружен (196k полигонов)");
      } catch (err) {
        console.warn("Real UNI-V fallback to procedural:", err);
      }
    }
    loadRealUniV();

    // ==================== UNI-V 2.0 TURBO: ЗАГРУЗКА СВОЕЙ МОДЕЛИ (.glb) ====================
    async function parseGlb(buf) {
      const dv = new DataView(buf);
      if (dv.getUint32(0, true) !== 0x46546C67) throw new Error("Это не файл .glb");
      let json = null, bin = null;
      for (let o = 12; o + 8 <= buf.byteLength;) {
        const len = dv.getUint32(o, true), type = dv.getUint32(o + 4, true);
        if (type === 0x4E4F534A) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, o + 8, len)));
        else if (type === 0x004E4942) bin = buf.slice(o + 8, o + 8 + len);
        o += 8 + len;
      }
      if (!json || !bin) throw new Error("Файл повреждён");
      const need = (json.extensionsRequired || []).find(x => /draco|meshopt|basisu/i.test(x));
      if (need) throw new Error("Модель сжата (" + need + "), сохраните без сжатия");
      const COMP = { 5120: [1, "getInt8", 127], 5121: [1, "getUint8", 255], 5122: [2, "getInt16", 32767], 5123: [2, "getUint16", 65535], 5125: [4, "getUint32", 1], 5126: [4, "getFloat32", 1] };
      const SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
      const bdv = new DataView(bin);
      const read = i => {
        const a = json.accessors[i], n = SIZE[a.type], [bytes, get, max] = COMP[a.componentType], out = new Float64Array(a.count * n);
        if (a.bufferView === undefined) return out;
        const v = json.bufferViews[a.bufferView], start = (v.byteOffset || 0) + (a.byteOffset || 0), stride = v.byteStride || bytes * n;
        for (let k = 0; k < a.count; k++) for (let c = 0; c < n; c++) {
          const x = bdv[get](start + k * stride + c * bytes, true);
          out[k * n + c] = a.normalized ? Math.max(-1, x / max) : x;
        }
        return out;
      };
      // текстуры цвета: берём цвет в каждой вершине
      const images = {};
      async function pixels(texIndex) {
        const tex = json.textures[texIndex], src = tex.source ?? tex.extensions?.EXT_texture_webp?.source;
        if (src === undefined || typeof createImageBitmap === "undefined") return null;
        if (!(src in images)) images[src] = (async () => {
          const im = json.images[src];
          let blob;
          if (im.bufferView !== undefined) { const v = json.bufferViews[im.bufferView]; blob = new Blob([new Uint8Array(bin, v.byteOffset || 0, v.byteLength)], { type: im.mimeType }); }
          else if (/^data:/.test(im.uri || "")) blob = await (await fetch(im.uri)).blob();
          else return null;
          const bmp = await createImageBitmap(blob), k = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
          const cv = document.createElement("canvas"); cv.width = Math.max(1, Math.round(bmp.width * k)); cv.height = Math.max(1, Math.round(bmp.height * k));
          const cx = cv.getContext("2d", { willReadFrequently: true }); cx.drawImage(bmp, 0, 0, cv.width, cv.height);
          return cx.getImageData(0, 0, cv.width, cv.height);
        })().catch(() => null);
        return images[src];
      }
      const mul = (a, b) => { const o = new Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]; return o; };
      const local = n => {
        if (n.matrix) return n.matrix;
        const [x, y, z, w] = n.rotation || [0, 0, 0, 1], [sx, sy, sz] = n.scale || [1, 1, 1], [tx, ty, tz] = n.translation || [0, 0, 0];
        return [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
          2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
          2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0, tx, ty, tz, 1];
      };
      const pos = [], nrm = [], col = [], mat = [], idx = [];
      const addPrim = async (prim, M, name) => {
        if ((prim.mode ?? 4) !== 4 || prim.attributes.POSITION === undefined) return;
        const P = read(prim.attributes.POSITION), count = P.length / 3;
        const N = prim.attributes.NORMAL !== undefined ? read(prim.attributes.NORMAL) : null;
        const I = prim.indices !== undefined ? read(prim.indices) : Float64Array.from({ length: count }, (_, i) => i);
        const m = json.materials?.[prim.material] || {}, pbr = m.pbrMetallicRoughness || {};
        const f = pbr.baseColorFactor || [1, 1, 1, 1];
        const label = ((m.name || "") + " " + name).toLowerCase();
        let kind = 1;
        if (/glass|window|windshield|стекл/.test(label) || m.alphaMode === "BLEND") kind = 2;
        else if (/tire|tyre|rubber|шин/.test(label)) kind = 4;
        else if (/head.?light|tail.?light|lamp|led|фар/.test(label) || (m.emissiveFactor || []).some(x => x > 0.2)) kind = 5;
        else if (/paint|body|carpaint|кузов|краск/.test(label)) kind = 0;
        else if (/chrome|rim|alloy|wheel|disc|brake|exhaust/.test(label)) kind = 3;
        const uvSet = pbr.baseColorTexture?.texCoord || 0, uvAcc = prim.attributes["TEXCOORD_" + uvSet];
        const img = pbr.baseColorTexture && uvAcc !== undefined ? await pixels(pbr.baseColorTexture.index) : null;
        const UV = img ? read(uvAcc) : null, base = pos.length / 3;
        // матрица нормалей = алгебраические дополнения
        const c = [M[5] * M[10] - M[6] * M[9], M[6] * M[8] - M[4] * M[10], M[4] * M[9] - M[5] * M[8],
          M[2] * M[9] - M[1] * M[10], M[0] * M[10] - M[2] * M[8], M[1] * M[8] - M[0] * M[9],
          M[1] * M[6] - M[2] * M[5], M[2] * M[4] - M[0] * M[6], M[0] * M[5] - M[1] * M[4]];
        const det = M[0] * c[0] + M[1] * c[1] + M[2] * c[2], flip = det < 0 ? -1 : 1;
        for (let i = 0; i < count; i++) {
          const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
          pos.push(M[0] * x + M[4] * y + M[8] * z + M[12], M[1] * x + M[5] * y + M[9] * z + M[13], M[2] * x + M[6] * y + M[10] * z + M[14]);
          if (N) {
            const a = N[i * 3], b = N[i * 3 + 1], d = N[i * 3 + 2];
            const nx = c[0] * a + c[1] * b + c[2] * d, ny = c[3] * a + c[4] * b + c[5] * d, nz = c[6] * a + c[7] * b + c[8] * d;
            const l = (Math.hypot(nx, ny, nz) || 1) * flip;
            nrm.push(nx / l, ny / l, nz / l);
          } else nrm.push(0, 0, 0);
          let r = f[0], g = f[1], b = f[2];
          if (img) {
            const u = UV[i * 2] - Math.floor(UV[i * 2]), v = UV[i * 2 + 1] - Math.floor(UV[i * 2 + 1]);
            const o = (Math.min(img.height - 1, Math.floor(v * img.height)) * img.width + Math.min(img.width - 1, Math.floor(u * img.width))) * 4;
            r *= Math.pow(img.data[o] / 255, 2.2); g *= Math.pow(img.data[o + 1] / 255, 2.2); b *= Math.pow(img.data[o + 2] / 255, 2.2);
          }
          // альфа 1 у кузова: тогда работают кнопки выбора цвета
          col.push(r, g, b, kind === 0 ? 1 : 0.9); mat.push(kind);
        }
        for (let i = 0; i + 2 < I.length; i += 3) {
          const a = base + I[i], b = base + I[i + 1], d = base + I[i + 2];
          idx.push(a, flip > 0 ? b : d, flip > 0 ? d : b);
          if (!N) {
            const u = [0, 1, 2].map(k => pos[b * 3 + k] - pos[a * 3 + k]), v = [0, 1, 2].map(k => pos[d * 3 + k] - pos[a * 3 + k]);
            const n = [(u[1] * v[2] - u[2] * v[1]) * flip, (u[2] * v[0] - u[0] * v[2]) * flip, (u[0] * v[1] - u[1] * v[0]) * flip];
            for (const j of [a, b, d]) for (let k = 0; k < 3; k++) nrm[j * 3 + k] += n[k];
          }
        }
      };
      const walk = async (i, parent, depth) => {
        const n = json.nodes[i], M = mul(parent, local(n));
        if (n.mesh !== undefined) for (const p of json.meshes[n.mesh].primitives) await addPrim(p, M, (n.name || "") + " " + (json.meshes[n.mesh].name || ""));
        if (depth < 64) for (const c of n.children || []) await walk(c, M, depth + 1);
      };
      const roots = json.scenes?.[json.scene || 0]?.nodes || json.nodes.map((_, i) => i);
      for (const r of roots) await walk(r, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 0);
      if (!idx.length) throw new Error("В модели нет треугольников");
      // подгоняем под игру: длина 4.7 м вдоль дороги, колёса на асфальте, по центру
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < pos.length; i++) { const k = i % 3; if (pos[i] < lo[k]) lo[k] = pos[i]; if (pos[i] > hi[k]) hi[k] = pos[i]; }
      const turn = hi[0] - lo[0] > hi[2] - lo[2];
      const s = 4.7 / (Math.max(hi[0] - lo[0], hi[2] - lo[2]) || 1), cx = (lo[0] + hi[0]) / 2, cz = (lo[2] + hi[2]) / 2;
      for (let i = 0; i < pos.length; i += 3) {
        const x = (pos[i] - cx) * s, z = (pos[i + 2] - cz) * s;
        pos[i] = turn ? z : x; pos[i + 1] = (pos[i + 1] - lo[1]) * s; pos[i + 2] = turn ? -x : z;
        let nx = nrm[i], ny = nrm[i + 1], nz = nrm[i + 2]; const l = Math.hypot(nx, ny, nz) || 1;
        nrm[i] = (turn ? nz : nx) / l; nrm[i + 1] = ny / l; nrm[i + 2] = (turn ? -nx : nz) / l;
      }
      return { pos, nrm, col, mat, idx };
    }

    const car20 = { mesh: null, turned: false };
    try { car20.turned = localStorage.getItem("car20-turn") === "1"; } catch (_) {}

    function store20(save) {
      return new Promise(done => {
        try {
          const open = indexedDB.open("univ20", 1);
          open.onupgradeneeded = () => open.result.createObjectStore("m");
          open.onerror = () => done(null);
          open.onsuccess = () => {
            const os = open.result.transaction("m", save ? "readwrite" : "readonly").objectStore("m");
            const q = save ? os.put(save, "glb") : os.get("glb");
            q.onsuccess = () => done(save ? null : q.result || null);
            q.onerror = () => done(null);
          };
        } catch (e) { done(null); }
      });
    }
    function uploadGlb(d) {
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const ab = (loc, data, size) => {
        const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
      };
      ab(0, d.pos, 3); ab(1, d.nrm, 3); ab(3, d.col, 4); ab(4, d.mat, 1);
      const e = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(d.idx), gl.STATIC_DRAW);
      gl.bindVertexArray(null);
      return { vao, count: d.idx.length, type: gl.UNSIGNED_INT };
    }
    // given — выбранный файл; иначе память телефона или assets/uni_v_20.glb
    async function load20(given) {
      try {
        let buf = given || await store20();
        if (!buf) { const r = await fetch("assets/uni_v_20.glb").catch(() => null); if (r && r.ok) buf = await r.arrayBuffer(); }
        if (!buf) return false;
        car20.mesh = uploadGlb(await parseGlb(buf));
        if (given) store20(given);
        return true;
      } catch (e) {
        console.warn("UNI-V 2.0 model failed", e);
        if (given) alert("Модель не загрузилась: " + e.message);
        return false;
      }
    }

    // ==================== PROCEDURAL AUDIO ENGINE (Turbocharged Inline-6 + Wet Tires + Rain) ====================
    const UNIV_IDLE = A["engine_idle.wav"];
    const UNIV_LOW = A["engine_low.wav"];
    const UNIV_HIGH = A["engine_high.wav"];
    const UNIV_COLD = A["engine_start.mp3"];
    const REAL_BANGS = {"long": [[A["bang_1.wav"], [0.03, 0.263, 0.53, 0.612, 0.686, 0.969, 1.06, 1.178, 1.283]], [A["bang_2.wav"], [0.04, 0.12, 0.196, 0.301, 0.394]], [A["bang_3.wav"], [0.038, 0.143]]], "one": [[A["bang_4.wav"], [0.025]], [A["bang_5.wav"], [0.024]], [A["bang_6.wav"], [0.018]], [A["bang_7.wav"], [0.021]]]};
    class SoundEngine {
      constructor() { this.ctx = null; this.enabled = true; this.started = false; }
      init() {
        if (this.started) { if (this.ctx && this.ctx.state === "suspended") this.ctx.resume(); return; }
        const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
        this.ctx = new AC();
        this.master = this.ctx.createGain();
        this.master.gain.value = 0.34;
        // акустика салона: низы плотнее, верхи глушатся стёклами
        this.cabLow = this.ctx.createBiquadFilter(); this.cabLow.type = "lowshelf"; this.cabLow.frequency.value = 180; this.cabLow.gain.value = 0;
        this.cabCut = this.ctx.createBiquadFilter(); this.cabCut.type = "lowpass"; this.cabCut.frequency.value = 18000; this.cabCut.Q.value = 0.5;
        this.cabVol = this.ctx.createGain();
        this.master.connect(this.cabLow).connect(this.cabCut).connect(this.cabVol).connect(this.ctx.destination);
        this.inCab = false;
        const rate = this.ctx.sampleRate, len = Math.floor(rate * 1.6), ir = this.ctx.createBuffer(2, len, rate);
        for (let c = 0; c < 2; c++) {
          const d = ir.getChannelData(c);
          for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3) * 0.35;
          for (const [t, a] of [[0.037, 0.9], [0.071, 0.7], [0.118, 0.55], [0.19, 0.4]]) d[Math.floor((t + c * 0.006) * rate)] += a;
        }
        const conv = this.ctx.createConvolver(); conv.buffer = ir;
        this.echo = this.ctx.createGain(); this.echo.gain.value = 0;
        this.cabVol.connect(conv).connect(this.echo).connect(this.ctx.destination);
        const dl = this.ctx.createDelay(0.5), fb = this.ctx.createGain(), lp = this.ctx.createBiquadFilter();
        dl.delayTime.value = 0.14; fb.gain.value = 0.55; lp.type = "lowpass"; lp.frequency.value = 2600;
        this.slap = this.ctx.createGain(); this.slap.gain.value = 0;
        this.cabVol.connect(dl); dl.connect(lp).connect(fb).connect(dl); lp.connect(this.slap).connect(this.ctx.destination);

        // Rich multi-oscillator engine synth
        this.ef = this.ctx.createBiquadFilter();
        this.ef.type = "lowpass"; this.ef.frequency.value = 460; this.ef.Q.value = 2.6;
        this.eg = this.ctx.createGain(); this.eg.gain.value = 0;
        this.ef.connect(this.eg).connect(this.master);

        this.o1 = this.ctx.createOscillator(); this.o1.type = "sawtooth";
        this.o2 = this.ctx.createOscillator(); this.o2.type = "triangle";
        this.o3 = this.ctx.createOscillator(); this.o3.type = "sawtooth";
        const g1 = this.ctx.createGain(); g1.gain.value = 0.38;
        const g2 = this.ctx.createGain(); g2.gain.value = 0.50;
        const g3 = this.ctx.createGain(); g3.gain.value = 0.22;
        this.o1.connect(g1).connect(this.ef);
        this.o2.connect(g2).connect(this.ef);
        this.o3.connect(g3).connect(this.ef);

        // Turbo spool whistle
        this.to = this.ctx.createOscillator(); this.to.type = "sine";
        this.tg = this.ctx.createGain(); this.tg.gain.value = 0;
        this.to.connect(this.tg).connect(this.master);

        // Noise buffer for wet asphalt spray, wind, rain & exhaust crackle
        const sz = this.ctx.sampleRate * 2;
        const buf = this.ctx.createBuffer(1, sz, this.ctx.sampleRate);
        const d = buf.getChannelData(0);
        for (let i = 0; i < sz; i++) d[i] = Math.random() * 2 - 1;
        this.noise = buf;

        // Wet tire road hiss + wind
        this.ws = this.ctx.createBufferSource(); this.ws.buffer = buf; this.ws.loop = true;
        this.wf = this.ctx.createBiquadFilter(); this.wf.type = "bandpass"; this.wf.frequency.value = 720; this.wf.Q.value = 0.7;
        this.wg = this.ctx.createGain(); this.wg.gain.value = 0;
        this.ws.connect(this.wf).connect(this.wg).connect(this.master);

        // Drift screech
        this.ss = this.ctx.createBufferSource(); this.ss.buffer = buf; this.ss.loop = true;
        this.sf = this.ctx.createBiquadFilter(); this.sf.type = "bandpass"; this.sf.frequency.value = 1750; this.sf.Q.value = 7;
        this.sg = this.ctx.createGain(); this.sg.gain.value = 0;
        this.ss.connect(this.sf).connect(this.sg).connect(this.master);

        // Ambient alpine rain
        this.rs = this.ctx.createBufferSource(); this.rs.buffer = buf; this.rs.loop = true;
        this.rf = this.ctx.createBiquadFilter(); this.rf.type = "highpass"; this.rf.frequency.value = 1400;
        this.rg = this.ctx.createGain(); this.rg.gain.value = 0;
        this.rs.connect(this.rf).connect(this.rg).connect(this.master);

        this.o1.start(); this.o2.start(); this.o3.start(); this.to.start();
        this.ws.start(); this.ss.start(); this.rs.start();
        this.started = true;
        this.loadSamples();
        this.loadBangs();
      }
      // Настоящий звук UNI-V из записи: холостой ход + разгон
      async loadSamples() {
        try {
          const dec = async b => this.ctx.decodeAudioData(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer);
          const [idle, low, high] = await Promise.all([dec(UNIV_IDLE), dec(UNIV_LOW), dec(UNIV_HIGH)]);
          // Басовая цепочка двигателя: подъём низов + мягкий перегруз (чтобы бас был слышен и на динамике телефона) + лимитер
          this.bass = this.ctx.createBiquadFilter(); this.bass.type = "lowshelf"; this.bass.frequency.value = 220; this.bass.gain.value = 5;
          const drive = this.drive = this.ctx.createWaveShaper();
          const hp = this.hp = this.ctx.createBiquadFilter(); hp.type = "highpass";
          drive.curve = Float32Array.from({ length: 1025 }, (_, i) => Math.tanh((i / 512 - 1) * 1.8));
          const lp = this.lp = this.ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 6000;
          const comp = this.ctx.createDynamicsCompressor(); comp.threshold.value = -10; comp.ratio.value = 6;
          const roar = this.roar = this.ctx.createBiquadFilter(); roar.type = "peaking"; roar.frequency.value = 420; roar.Q.value = 0.8; roar.gain.value = 8;
          this.bass.connect(roar).connect(hp).connect(drive).connect(lp).connect(comp).connect(this.master);
          const play = buf => {
            const s = this.ctx.createBufferSource(), g = this.ctx.createGain();
            s.buffer = buf; s.loop = true; g.gain.value = 0;
            s.connect(g).connect(this.bass); s.start();
            return { s, g };
          };
          this.idle = play(idle); this.low = play(low); this.load = play(high);
          this.setSport(!!this.sport);
        } catch (e) { console.warn("sound samples failed", e); }
      }
      async startCold() {
        const raw = Uint8Array.from(atob(UNIV_COLD), c => c.charCodeAt(0)).buffer;
        const s = this.ctx.createBufferSource(), g = this.ctx.createGain();
        s.buffer = await this.ctx.decodeAudioData(raw);
        const cut = this.ctx.createBiquadFilter(); cut.type = "highpass"; cut.frequency.value = this.sport ? 20 : 140;
        g.gain.value = this.sport ? 1.8 : 1.2; s.connect(cut).connect(g).connect(this.master); s.start();
        this.cold = { s, g };
        return s.buffer.duration;
      }
      stopCold() {
        if (!this.cold) return;
        const n = this.ctx.currentTime;
        this.cold.g.gain.setTargetAtTime(0, n, 0.25); this.cold.s.stop(n + 1.2); this.cold = null;
      }
      silence() {
        if (!this.started) return;
        for (const g of [this.idle?.g, this.low?.g, this.load?.g, this.eg, this.tg, this.wg, this.sg])
          if (g) g.gain.setTargetAtTime(0, this.ctx.currentTime, 0.12);
      }
      setEnabled(on) {
        this.enabled = on;
        if (this.master) this.master.gain.setTargetAtTime(on ? 0.34 : 0, this.ctx.currentTime, 0.06);
      }
      setTunnel(on) {
        if (!this.echo || this.inTunnel === on) return;
        this.inTunnel = on;
        this.slap.gain.setTargetAtTime(on ? 0.7 : 0, this.ctx.currentTime, on ? 0.1 : 0.3);
        this.echo.gain.setTargetAtTime(on ? 1.6 : 0, this.ctx.currentTime, on ? 0.15 : 0.35);
      }
      setCabin(on) {
        if (!this.cabCut || this.inCab === on) return;
        this.inCab = on;
        const n = this.ctx.currentTime;
        this.cabCut.frequency.setTargetAtTime(on ? 1300 : 18000, n, 0.12);
        this.cabLow.gain.setTargetAtTime(on ? 5 : 0, n, 0.12);
        this.cabVol.gain.setTargetAtTime(on ? 0.8 : 1, n, 0.12);
      }
      setSport(on) {
        this.sport = on;
        if (!this.bass) return;
        const n = this.ctx.currentTime, set = (p, v) => p.setTargetAtTime(v, n, 0.08);
        set(this.bass.gain, on ? 5 : -10);
        set(this.roar.gain, on ? 8 : 0);
        set(this.hp.frequency, on ? 20 : 120);
        this.drive.curve = Float32Array.from({ length: 1025 }, (_, i) => { const x = i / 512 - 1; return on ? Math.tanh(x * 1.8) : x; });
      }
      update(rpm, thr, kmh, boost, drift, wetness, rain, spool = 0) {
        if (!this.started || !this.enabled) return;
        const n = this.ctx.currentTime;
        const f = 34 + (rpm / 7200) * 182;
        if (this.load) {
          const k = clamp((rpm - 900) / 1600, 0, 1);
          const hz = 45 + clamp(rpm / 7200, 0, 1) * 150; // частота выхлопа по оборотам
          const h = clamp((rpm - 2800) / 2400, 0, 1) * Math.PI / 2; // переход низы → верха
          this.low.s.playbackRate.setTargetAtTime(hz / 90, n, 0.05);
          this.load.s.playbackRate.setTargetAtTime(hz / 160, n, 0.05);
          const vol = k * (0.35 + thr * 1.2 + (boost ? 0.3 : 0));
          this.low.g.gain.setTargetAtTime(vol * Math.cos(h), n, 0.06);
          this.load.g.gain.setTargetAtTime(vol * Math.sin(h), n, 0.06);
          this.lp.frequency.setTargetAtTime(thr ? 6000 : 1500, n, 0.08);
          this.idle.g.gain.setTargetAtTime((1 - k) * 1.3, n, 0.08);
        }
        this.o1.frequency.setTargetAtTime(f, n, 0.03);
        this.o2.frequency.setTargetAtTime(f * 1.498, n, 0.03);
        this.o3.frequency.setTargetAtTime(f * 2.005, n, 0.03);
        this.ef.frequency.setTargetAtTime(220 + thr * 620 + (rpm / 7200) * 1050 + (boost ? 680 : 0), n, 0.05);
        this.eg.gain.setTargetAtTime(this.load ? 0 : 0.11 + thr * 0.16 + (boost ? 0.10 : 0), n, 0.05);

        const sp = spool * (boost ? 1.25 : 1); // свист турбины
        this.to.frequency.setTargetAtTime(1400 + spool * 2600 + rpm * 0.12, n, 0.12);
        this.tg.gain.setTargetAtTime(sp * sp * 0.045, n, 0.08);

        const sn = clamp(kmh / 240, 0, 1);
        this.wf.frequency.setTargetAtTime(340 + sn * 1550 + wetness * 320, n, 0.08);
        this.wg.gain.setTargetAtTime(sn * 0.008, n, 0.08);

        this.sg.gain.setTargetAtTime(drift ? clamp(sn * 0.11, 0, 0.10) : 0, n, 0.04);
        this.rg.gain.setTargetAtTime(rain * 0.015, n, 0.25);
      }
      // Сброс давления: "пшшш" перепускного клапана
      blowOff(power) {
        if (!this.started || !this.enabled) return;
        const n = this.ctx.currentTime;
        if (n < (this.bovUntil || 0)) return;
        this.bovUntil = n + 0.35;
        const s = this.ctx.createBufferSource(); s.buffer = this.noise;
        const f = this.ctx.createBiquadFilter(); f.type = "bandpass"; f.Q.value = 1.4;
        f.frequency.setValueAtTime(4200, n); f.frequency.exponentialRampToValueAtTime(1100, n + 0.32);
        const g = this.ctx.createGain();
        g.gain.setValueAtTime(0.001, n); g.gain.exponentialRampToValueAtTime(0.32 * power, n + 0.02); g.gain.exponentialRampToValueAtTime(0.001, n + 0.34);
        s.connect(f).connect(g).connect(this.master); s.start(n); s.stop(n + 0.36);
      }
      // Свист пролетающей мимо машины; side: -1 слева, 1 справа
      whoosh(side, power) {
        if (!this.started || !this.enabled) return;
        const n = this.ctx.currentTime, s = this.ctx.createBufferSource(); s.buffer = this.noise;
        const f = this.ctx.createBiquadFilter(); f.type = "bandpass"; f.Q.value = 1.1;
        f.frequency.setValueAtTime(500, n); f.frequency.exponentialRampToValueAtTime(1900, n + 0.14); f.frequency.exponentialRampToValueAtTime(280, n + 0.5);
        const g = this.ctx.createGain();
        g.gain.setValueAtTime(0.001, n); g.gain.exponentialRampToValueAtTime(0.12 + power * 0.25, n + 0.13); g.gain.exponentialRampToValueAtTime(0.001, n + 0.52);
        let out = s.connect(f).connect(g);
        if (this.ctx.createStereoPanner) { const pan = this.ctx.createStereoPanner(); pan.pan.value = side * 0.7; out = out.connect(pan); }
        out.connect(this.master); s.start(n); s.stop(n + 0.55);
      }
      // Настоящие отстрелы из записи UNI-V: long — очереди, one — одиночные; возвращает моменты хлопков
      bang(kind = "one") {
        if (!this.started || !this.enabled || !this.real) return [];
        const list = this.real[kind], k = Math.floor(Math.random() * list.length);
        const s = this.ctx.createBufferSource(), g = this.ctx.createGain();
        s.buffer = list[k].buf; s.playbackRate.value = 0.96 + Math.random() * 0.08;
        g.gain.value = 2.4; s.connect(g).connect(this.master); s.start();
        return list[k].peaks;
      }
      async loadBangs() {
        const dec = async ([b, peaks]) => ({ peaks, buf: await this.ctx.decodeAudioData(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer) });
        try { this.real = { long: await Promise.all(REAL_BANGS.long.map(dec)), one: await Promise.all(REAL_BANGS.one.map(dec)) }; }
        catch (e) { console.warn("bang samples failed", e); }
      }
      pop(boost) {
        if (!this.started || !this.enabled) return;
        const n = this.ctx.currentTime;
        const s = this.ctx.createBufferSource(); s.buffer = this.noise;
        const fl = this.ctx.createBiquadFilter(); fl.type = "bandpass"; fl.frequency.value = boost ? 260 : 180; fl.Q.value = 1.6;
        const g = this.ctx.createGain();
        g.gain.setValueAtTime(boost ? 0.28 : 0.07, n);
        g.gain.exponentialRampToValueAtTime(0.001, n + 0.16);
        s.connect(fl).connect(g).connect(this.master);
        s.start(n); s.stop(n + 0.19);
      }
    }
    const sound = new SoundEngine();

    // ==================== PRESETS & GAME STATE ====================
    const PAINTS = [
      [0.38, 0.50, 0.46], // Passo Sera Olive Metallic Grey (signature screenshot match!)
      [0.34, 0.38, 0.41], // Atomic Grey
      [0.86, 0.88, 0.90], // Pearl White
      [0.09, 0.24, 0.16], // Alpine British Green
      [0.12, 0.32, 0.78], // Cyber Blue
      [0.72, 0.10, 0.10], // Flame Red
      [0.05, 0.06, 0.07], // Obsidian Black
    ];

    const TIMES = [
      {
        label: "🌅 Рассвет",
        sunDir: [0.05, 0.20, -0.98],
        sunColor: [0.85, 0.70, 0.50],
        skyZenith: [0.34, 0.44, 0.44],
        skyHorizon: [0.70, 0.62, 0.48],
        fogColor: [0.64, 0.59, 0.44],
        groundBounce: [0.14, 0.17, 0.12],
        fogDensity: 0.0076, isNight: 0.06, wetness: 0.35, rain: 0.0, rays: 0.0, wind: 0.65, bloom: 0.08
      },
      {
        label: "☀️ Альпы",
        sunDir: [-0.28, 0.44, -0.85],
        sunColor: [1.38, 1.16, 0.88],
        skyZenith: [0.22, 0.44, 0.72],
        skyHorizon: [0.76, 0.85, 0.92],
        fogColor: [0.66, 0.74, 0.80],
        groundBounce: [0.22, 0.19, 0.12],
        fogDensity: 0.0032, isNight: 0.0, wetness: 0.42, rain: 0.0, rays: 0.0, wind: 0.5, bloom: 0.07
      },
      {
        label: "🌧️ Дождь",
        sunDir: [-0.18, 0.34, -0.92],
        sunColor: [0.92, 1.02, 1.12],
        skyZenith: [0.24, 0.30, 0.36],
        skyHorizon: [0.54, 0.60, 0.64],
        fogColor: [0.46, 0.52, 0.56],
        groundBounce: [0.10, 0.12, 0.12],
        fogDensity: 0.0102, isNight: 0.26, wetness: 1.0, rain: 1.0, rays: 0.0, wind: 1.45, bloom: 0.12
      },
      {
        label: "🌙 Ночь",
        sunDir: [0.16, 0.48, -0.86],
        sunColor: [0.36, 0.50, 0.86],
        skyZenith: [0.018, 0.032, 0.072],
        skyHorizon: [0.07, 0.12, 0.19],
        fogColor: [0.045, 0.075, 0.115],
        groundBounce: [0.03, 0.04, 0.06],
        fogDensity: 0.0088, isNight: 1.0, wetness: 1.0, rain: 0.25, rays: 0.0, wind: 0.8, bloom: 0.22
      }
    ];

    const QUALITY = [
      { label: "⚡ FPS", maxDpr: 0.85, raySteps: 8 },
      { label: "⚖️ Баланс", maxDpr: 1.25, raySteps: 12 },
      { label: "✨ Ультра", maxDpr: 1.75, raySteps: 16 },
    ];

    const CAMS = ["Chase", "Low", "Салон", "360°"];

    const state = {
      started: false, timeIdx: 0, camIdx: 0, paintIdx: 0, qIdx: 1,
      wingMode: 0, wingLift: 0, trafficOn: true,
      gyro: false, gyroSteer: 0,
      roadZ: 0, carX: 0.0, carVx: 0, speedMs: 0, steer: 0, yaw: 0, roll: 0, pitch: 0,
      wheelSpin: 0, gear: 1, rpm: 900, boosting: false, braking: false, drifting: false,
      orbitA: 0.28, orbitP: 0.20, dragging: false, dx: 0, dy: 0, camLagX: 0,
      curveA: 1.0, curveB: 0.7, hillA: 0.8, toastT: 0,
      fpsAcc: 0, fpsFrames: 0, fpsDisp: 60
    };

    // Поток: три полосы попутных и три встречных
    const traffic = [];
    [[-3.7, 30], [0, 24], [3.7, 19]].forEach(([x, v], l) => {
      for (let i = 0; i < 3; i++) traffic.push({ x, lane: x, speed: v, base: v, dir: -1, z: -34 - i * 92 - l * 27, type: (l * 3 + i) % 8 });
    });
    [[-10.1, 31], [-13.8, 26], [-17.5, 21]].forEach(([x, v], l) => {
      for (let i = 0; i < 4; i++) traffic.push({ x, lane: x, speed: v, base: v, dir: 1, z: -20 - i * 74 - l * 23, type: (l * 2 + i + 3) % 8 });
    });
    const halfLen = t => [2.2, 2.3, 2.2, 4.2, 2.3, 2.4, 4.6, 2.3, 2.2, 2.3, 2.4, 2.2, 2.3][t];
    // ==================== ЖИВОЙ ПОТОК ====================
    const LANES = [-3.7, 0, 3.7], CARS = [0, 1, 2, 4, 5, 7, 8, 9, 10, 11, 12], HEAVY = [3, 6];
    // ставит машину впереди так, чтобы всегда оставался проезд «в шашки»
    function spawnTraffic(tc, from) {
      for (let k = 0; k < 14; k++) {
        const z = from - Math.random() * 30 - k * 11;
        if (z < -261) break;
        const lane = LANES[Math.floor(Math.random() * 3)];
        const near = traffic.filter(o => o !== tc && o.dir < 0 && Math.abs(o.z - z) < 20);
        if (near.some(o => Math.abs(o.lane - lane) < 2 || Math.abs((o.next ?? o.lane) - lane) < 2)) continue;
        if (new Set(near.map(o => o.lane)).size >= 2) continue;
        const right = lane > 1;
        const type = right && Math.random() < 0.4 ? HEAVY[Math.floor(Math.random() * 2)] : CARS[Math.floor(Math.random() * CARS.length)];
        // левая полоса быстрее, правая медленнее
        const base = (lane < -1 ? 28 : right ? 17 : 22.5) + Math.random() * 5 - (HEAVY.includes(type) ? 2 : 0);
        Object.assign(tc, { x: lane, lane, z, type, base, speed: base, vx: 0, next: null, sig: 0, braking: false });
        return true;
      }
      return false;
    }
    // плотность растёт от 7 до 16 попутных машин по мере пути
    function updateDensity(reset) {
      if (reset) {
        state.trafficFrom = state.roadZ;
        for (let i = traffic.length - 1; i >= 0; i--) if (traffic[i].dir < 0) traffic.splice(i, 1);
      }
      const want = Math.min(16, 7 + Math.floor(Math.max(0, state.roadZ - (state.trafficFrom || 0)) / 220));
      let have = traffic.filter(o => o.dir < 0).length;
      while (have < want) {
        const tc = { dir: -1, z: 999, lane: 99 };
        if (!spawnTraffic(tc, reset ? -30 - have * 24 : -170)) break;
        traffic.push(tc); have++;
      }
    }

    const keys = {}, touch = { l:false, r:false, g:false, b:false, s:false, d:false };
    const rainDrops = Array.from({ length: 120 }, () => ({ x: Math.random(), y: Math.random(), len: 14 + Math.random() * 24, sp: 0.7 + Math.random() * 0.6 }));
    const spray = [];
    const motes = Array.from({ length: 44 }, () => ({ x: Math.random(), y: Math.random(), r: 1 + Math.random() * 2.0, sp: 0.25 + Math.random() * 0.55 }));

    // ==================== UI BINDINGS ====================
    const elSprint = document.createElement("div");
    elSprint.style.cssText = "position:fixed;left:50%;top:88px;transform:translateX(-50%);z-index:28;display:none;white-space:nowrap;padding:8px 16px;border-radius:14px;background:rgba(10,12,14,.8);border:1px solid #f5c678;color:#fff;font:800 18px Arial;pointer-events:none";
    document.body.appendChild(elSprint);
    try { state.best = +localStorage.getItem("best100") || 0; } catch (_) {}
    const elSpeed = document.getElementById("hud-speed");
    const elGear = document.getElementById("hud-gear");
    const elRpmArc = document.getElementById("rpm-arc");
    const elDist = document.getElementById("hud-dist");
    const elFps = document.getElementById("hud-fps");
    const elToast = document.getElementById("toast");
    const elBoost = document.createElement("div");
    elBoost.style.cssText = "position:absolute;left:50%;bottom:5px;transform:translateX(-50%);white-space:nowrap;font:800 8px system-ui;color:#f5c678;text-shadow:0 1px 6px #000";
    document.querySelector(".dial-wrap").appendChild(elBoost);

    function toast(t) { elToast.textContent = t; elToast.classList.add("show"); state.toastT = 1.8; }
    function haptic(ms) { if (navigator.vibrate) try { navigator.vibrate(ms); } catch (_) {} }

    const bEngine = document.createElement("button");
    bEngine.textContent = "START\nSTOP";
    bEngine.id = "btn-engine"; bEngine.className = "";
    document.body.appendChild(bEngine);
    async function startEngine() {
      if (!state.started || state.eng !== "off") return;
      sound.init(); state.eng = "starting"; state.engAt = performance.now(); state.coldLen = 6; haptic(40);
      const id = state.engId = (state.engId || 0) + 1;
      try {
        const len = await sound.startCold();
        if (state.engId !== id) return sound.stopCold();
        state.coldLen = len; state.engAt = performance.now();
      } catch (e) { console.warn("cold start failed", e); }
    }
    function toggleEngine() {
      if (state.eng === "off") return startEngine();
      state.eng = "off"; state.engId++; state.boosting = false; sound.stopCold(); sound.silence();
      toast("Двигатель заглушен");
    }
    bEngine.addEventListener("click", toggleEngine);
    const lampsOn = () => state.eng !== "off" && (state.lamps ?? (TIMES[state.timeIdx].isNight > 0.2 || state.nightK > 0.4 || (state.started && !state.parked && zoneAt(state.roadZ) === "tunnel")));
    state.lampsOn = lampsOn;
    const bLamp = document.createElement("button");
    bLamp.id = "btn-lamp"; bLamp.className = "cbtn"; bLamp.textContent = "💡 Фары"; bLamp.style.whiteSpace = "nowrap";
    document.getElementById("btn-sound").before(bLamp);
    function toggleLamps() {
      if (state.eng === "off") return toast("Сначала заведите двигатель");
      state.lamps = !lampsOn(); toast(state.lamps ? "Фары включены" : "Фары выключены");
    }
    bLamp.addEventListener("click", toggleLamps);
    window.addEventListener("keydown", e => { if (e.code === "KeyL" && !e.repeat && state.started) toggleLamps(); });
    const bSport = document.getElementById("t-boost");
    function toggleSport() {
      sound.init(); touch.s = !touch.s; sound.setSport(touch.s);
      bSport.classList.toggle("sport-on", touch.s); haptic(20);
      toast(touch.s ? "Sport+ включён" : "Обычный режим");
    }
    bSport.addEventListener("pointerdown", e => { e.preventDefault(); toggleSport(); });
    document.getElementById("t-pops").addEventListener("pointerdown", e => { e.preventDefault(); backfire(); });
    function backfire() {
      if (!state.eng || state.eng === "off") return;
      state.flame = 0.45; haptic(30);
      if (!sound.sport) return [0, 90, 210].forEach(t => setTimeout(() => sound.pop(false), t));
      // Sport+: запись настоящих отстрелов, пламя в такт хлопкам
      if (performance.now() < (state.bangUntil || 0)) return;
      state.bangUntil = performance.now() + 900;
      for (const t of sound.bang("long")) setTimeout(() => { if (state.eng !== "off") state.flame = 0.16; }, t * 1000);
    }
    window.addEventListener("keydown", e => {
      if (e.repeat) return;
      if (e.code === "Enter" && state.started) toggleEngine();
      if (e.code === "KeyF") backfire();
    });

    document.getElementById("btn-start").addEventListener("click", () => {
      sound.init();
      state.started = true;
      // Стоим на парковке с заглушенным двигателем
      Object.assign(state, { parked: true, eng: "off", speedMs: 0, carX: 0, carVx: 0, roll: 0, pitch: 0, heave: 0, lotZ: 0, leaving: false, yaw: 0, steer: 0, savedCam: state.camIdx, camIdx: 3, orbitA: 0.7, orbitP: 0.18 });
      bEngine.style.display = "block";
      toast("Заведите двигатель: кнопка START внизу");
      document.getElementById("start-overlay").classList.add("hidden");
      sound.pop(false);
      haptic(20);
    });

    const bSound = document.getElementById("btn-sound");
    bSound.addEventListener("click", () => {
      sound.init(); sound.setEnabled(!sound.enabled);
      bSound.classList.toggle("active", sound.enabled);
      bSound.textContent = sound.enabled ? "🔊" : "🔇";
    });

    const bTime = document.getElementById("btn-time");
    bTime.addEventListener("click", () => {
      state.timeIdx = (state.timeIdx + 1) % TIMES.length;
      bTime.textContent = TIMES[state.timeIdx].label;
      toast("Погода: " + TIMES[state.timeIdx].label);
    });

    const bCam = document.getElementById("btn-cam");
    bCam.addEventListener("click", () => {
      state.camIdx = (state.camIdx + 1) % CAMS.length;
      bCam.textContent = "🎥 " + CAMS[state.camIdx];
      toast("Камера: " + CAMS[state.camIdx]);
    });

    const bWing = document.getElementById("btn-wing");
    bWing.addEventListener("click", () => {
      state.wingMode = (state.wingMode + 1) % 3;
      bWing.classList.toggle("active", state.wingMode === 1);
      toast(["Крыло: АВТО", "Крыло: ОТКРЫТО", "Крыло: ЗАКРЫТО"][state.wingMode]);
    });

    const bTraffic = document.getElementById("btn-traffic");
    bTraffic.addEventListener("click", () => {
      state.trafficOn = !state.trafficOn;
      bTraffic.classList.toggle("active", state.trafficOn);
      toast(state.trafficOn ? "Трафик: ВКЛ" : "Трафик: ВЫКЛ (соло)");
    });

    const bQ = document.getElementById("btn-quality");
    bQ.addEventListener("click", () => {
      state.qIdx = (state.qIdx + 1) % QUALITY.length;
      bQ.textContent = QUALITY[state.qIdx].label;
      resize();
      toast("Графика: " + QUALITY[state.qIdx].label);
    });

    const bGyro = document.getElementById("btn-gyro");
    window.addEventListener("deviceorientation", e => {
      if (!state.gyro) return;
      const a = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
      let t = Math.abs(a) === 90 ? (a === 90 ? 1 : -1) * (e.beta || 0) : (e.gamma || 0);
      if (Math.abs(t) < 3) t = 0;
      state.gyroSteer = clamp(t / 22, -1, 1);
    });
    bGyro.addEventListener("click", async () => {
      if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
        try { await DeviceOrientationEvent.requestPermission(); } catch (_) {}
      }
      state.gyro = !state.gyro;
      bGyro.classList.toggle("active", state.gyro);
      toast(state.gyro ? "Наклон включён" : "Наклон выключен");
    });

    document.getElementById("btn-full").addEventListener("click", async () => {
      try {
        if (!document.fullscreenElement) {
          await document.documentElement.requestFullscreen();
          if (screen.orientation && screen.orientation.lock) try { await screen.orientation.lock("landscape"); } catch (_) {}
        } else await document.exitFullscreen();
      } catch (_) { toast("Поверните устройство горизонтально"); }
    });

    document.querySelectorAll(".swatch").forEach(b => b.addEventListener("click", () => {
      document.querySelectorAll(".swatch").forEach(x => x.classList.remove("active"));
      b.classList.add("active");
      state.paintIdx = +b.dataset.color;
    }));

    // ==================== ДВЕ МАШИНЫ: UNI-V и UNI-V 2.0 TURBO ====================
    const bCar = document.createElement("button"); bCar.className = "cbtn";
    const bTurn = document.createElement("button"); bTurn.className = "cbtn"; bTurn.textContent = "↻ Развернуть";
    document.getElementById("btn-sound").before(bCar, bTurn);
    const pick20 = document.createElement("label");
    pick20.style.cssText = "display:block;width:fit-content;margin:8px auto 0;padding:11px 20px;border-radius:30px;border:1px solid #f5c678;color:#f5c678;font:600 14px system-ui;cursor:pointer";
    const pick20Text = document.createTextNode("Загрузить модель UNI-V 2.0 (.glb)");
    const pick20Input = document.createElement("input"); pick20Input.type = "file"; pick20Input.style.display = "none";
    pick20.append(pick20Text, pick20Input);
    document.getElementById("btn-start").after(pick20);
    function setCar(n) {
      state.car = n;
      try { localStorage.setItem("car", n); } catch (_) {}
      bCar.textContent = n ? "🚘 2.0 TURBO" : "🚘 UNI-V";
      bTurn.style.display = n && car20.mesh ? "" : "none";
      elBoost.style.display = n ? "block" : "none";
      document.querySelector(".hero-kicker").textContent = n ? "Changan UNI-V 2.0 TURBO • 233 л.с." : "Changan UNI-V • Photoreal WebGL2";
    }
    bCar.addEventListener("click", () => { setCar(state.car ? 0 : 1); toast(state.car ? "UNI-V 2.0 TURBO" : "UNI-V"); });
    bTurn.addEventListener("click", () => {
      car20.turned = !car20.turned;
      try { localStorage.setItem("car20-turn", car20.turned ? "1" : "0"); } catch (_) {}
    });
    pick20Input.addEventListener("change", async () => {
      const f = pick20Input.files[0];
      if (!f) return;
      pick20Text.textContent = "Загружаю модель…";
      const ok = await load20(await f.arrayBuffer());
      pick20Text.textContent = ok ? "Модель 2.0 загружена ✓ (заменить)" : "Загрузить модель UNI-V 2.0 (.glb)";
      pick20Input.value = "";
      if (ok) setCar(1);
    });
    let savedCar = 1;
    try { savedCar = localStorage.getItem("car") === "0" ? 0 : 1; } catch (_) {}
    setCar(savedCar);
    load20().then(ok => { if (ok) { pick20Text.textContent = "Модель 2.0 загружена ✓ (заменить)"; setCar(state.car); } });

    // Touch/mouse orbit drag in 360° mode (or any drag switches nicely)
    canvas.addEventListener("pointerdown", e => {
      state.dragging = true; state.dx = e.clientX; state.dy = e.clientY;
    });
    window.addEventListener("pointerup", () => state.dragging = false);
    window.addEventListener("pointermove", e => {
      if (!state.dragging) return;
      state.orbitA -= (e.clientX - state.dx) * 0.008;
      state.orbitP = clamp(state.orbitP + (e.clientY - state.dy) * 0.005, 0.06, 0.65);
      state.dx = e.clientX; state.dy = e.clientY;
    });

    window.addEventListener("keydown", e => {
      if (["ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Space"].includes(e.code)) e.preventDefault();
      keys[e.code] = true;
      if (e.code === "KeyC") bCam.click();
      if (e.code === "KeyT") bTime.click();
      if (e.code === "KeyE") bWing.click();
      if (e.code === "KeyR") bTraffic.click();
      if (e.code === "Enter" && !state.started) document.getElementById("btn-start").click();
    });
    window.addEventListener("keyup", e => keys[e.code] = false);

    [["t-left","l"],["t-right","r"],["t-gas","g"],["t-brake","b"],["t-drift","d"]].forEach(([id, k]) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("pointerdown", e => { e.preventDefault(); sound.init(); touch[k] = true; el.classList.add("pressed"); });
      ["pointerup","pointercancel","pointerleave"].forEach(ev => el.addEventListener(ev, () => { touch[k] = false; el.classList.remove("pressed"); }));
    });

    function resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, QUALITY[state.qIdx].maxDpr);
      const w = Math.max(2, Math.floor(window.innerWidth * dpr));
      const h = Math.max(2, Math.floor(window.innerHeight * dpr));
      canvas.width = w; canvas.height = h;
      fxCanvas.width = w; fxCanvas.height = h;
      createFBOs(w, h);
    }
    window.addEventListener("resize", resize);
    resize();
    document.getElementById("btn-quality").textContent = QUALITY[state.qIdx].label;

    // ==================== MAIN LOOP ====================
    let lastT = performance.now(), elapsed = 0;

    // Мягкие тени и свет фар: плоские пятна с полупрозрачным смешиванием
    let shadowMesh = null, beamMesh = null;
    function flat(rows, col, mat) {
      const m = new MB();
      m.loft(rows.map(([z, w]) => ({ z, cy: 0.002, pts: [[0,0],[w*0.6,0],[w,0],[w*0.6,0.004],[0,0.004],[-w*0.6,0.004],[-w,0],[-w*0.6,0]] })), col, mat);
      return m.up();
    }
    function drawBlend(mesh, model, curve, em, alpha, additive) {
      gl.enable(gl.BLEND); gl.blendColor(0, 0, 0, alpha);
      gl.blendFunc(gl.CONSTANT_ALPHA, additive ? gl.ONE : gl.ONE_MINUS_CONSTANT_ALPHA);
      gl.depthMask(false); drawMesh(mesh, model, curve, em);
      gl.depthMask(true); gl.disable(gl.BLEND);
    }
    function drawShadow(model, curve) {
      shadowMesh = shadowMesh || flat([[-2.45,0.5],[-2.1,0.98],[2.1,0.98],[2.45,0.5]], [0,0,0,1], 4);
      // два слоя: широкий светлый край и плотный центр
      drawBlend(shadowMesh, mat4.mul(model, mat4.sc(1.14, 1, 1.07)), curve, 1.0, 0.3, false);
      drawBlend(shadowMesh, mat4.mul(model, mat4.sc(0.92, 1.5, 0.94)), curve, 1.0, 0.45, false);
    }
    function drawBeams(carX, curve) {
      beamMesh = beamMesh || flat([[-9,1.3],[-6.5,1.1],[-3.8,0.65],[-2.3,0.22]], [1.0,0.93,0.78,1], 5);
      const night = TIMES[state.timeIdx].isNight > 0.2;
      for (const x of [-0.65, 0.65]) for (let i = 0; i < 6; i++) {
        const w = 1.25 - i * 0.18, len = 1.12 - i * 0.09;
        const m = mat4.mul(mat4.tr(carX + x, 0.022 + i * 0.002, -2.2), mat4.mul(mat4.sc(w, 1, len), mat4.tr(0, 0, 2.2)));
        drawBlend(beamMesh, m, curve, 1.0, night ? 0.022 : 0.035, true);
      }
    }

    // ==================== САЛОН (вид от первого лица) ====================
    let cab = null;
    // брус от точки a до точки b: w — ширина, d — толщина
    function beam(a, b, w, d) {
      const y = [b[0]-a[0], b[1]-a[1], b[2]-a[2]];
      let x = [y[1], -y[0], 0];
      if (Math.hypot(x[0], x[1]) < 1e-4) x = [1, 0, 0];
      const lx = Math.hypot(...x); x = x.map(v => v / lx);
      let z = [x[1]*y[2]-x[2]*y[1], x[2]*y[0]-x[0]*y[2], x[0]*y[1]-x[1]*y[0]];
      const lz = Math.hypot(...z); z = z.map(v => v / lz);
      const m = mat4.id();
      for (let i = 0; i < 3; i++) { m[i] = x[i]*w; m[4+i] = y[i]; m[8+i] = z[i]*d; m[12+i] = (a[i]+b[i])/2; }
      return m;
    }
    function drawCockpit(carM) {
      if (!cab) {
        const cube = (col, mat) => { const m = new MB(); m.box(0, 0, 0, 1, 1, 1, col, mat); return m.up(); };
        cab = { soft: cube([0.035,0.038,0.045,1], 4), gloss: cube([0.015,0.017,0.022,1], 1), leather: cube([0.075,0.072,0.075,1], 4),
          metal: cube([0.6,0.62,0.66,1], 3), led: cube([0.1,0.85,0.95,1], 5), red: cube([1.0,0.25,0.12,1], 5),
          screen: cube([0.04,0.16,0.28,1], 5), paint: cube([0.5,0.5,0.5,1], 0) };
      }
      const box = (mesh, x, y, z, w, h, d, em = 1.0) => drawMesh(mesh, mat4.mul(carM, mat4.mul(mat4.tr(x, y, z), mat4.sc(w, h, d))), true, em);
      const bar = (mesh, a, b, w, d, em = 1.0) => drawMesh(mesh, mat4.mul(carM, beam(a, b, w, d)), true, em);
      cab.accent = cab.accent || (() => { const m = new MB(); m.box(0, 0, 0, 1, 1, 1, [0.62,0.07,0.04,1], 4); return m.up(); })();
      const off = state.eng === "off";
      const turned = (mesh, x, y, z, a, w, h, d, em = 1.0) => drawMesh(mesh, mat4.mul(carM, mat4.mul(mat4.tr(x, y, z), mat4.mul(mat4.ry(a), mat4.sc(w, h, d)))), true, em);
      box(cab.paint, 0, 0.70, -1.55, 1.7, 0.08, 1.2);                 // капот
      // двухъярусная торпедо: тонкая верхняя полка, скрытый дефлектор, нижний ярус
      box(cab.soft, 0, 0.875, -0.84, 1.66, 0.05, 0.34);
      box(cab.gloss, 0, 0.825, -0.76, 1.66, 0.05, 0.16);
      box(cab.metal, 0.46, 0.828, -0.676, 0.62, 0.008, 0.01);
      box(cab.led, 0, 0.797, -0.668, 1.62, 0.006, 0.01, 0.9);
      box(cab.leather, 0, 0.74, -0.70, 1.66, 0.11, 0.16);
      box(cab.gloss, 0, 0.55, -0.72, 1.66, 0.28, 0.10);
      box(cab.accent, 0.50, 0.735, -0.615, 0.62, 0.022, 0.012);
      // парящая приборка над рулём
      box(cab.gloss, -0.36, 0.975, -0.70, 0.31, 0.10, 0.035);
      box(cab.screen, -0.36, 0.975, -0.679, 0.285, 0.08, 0.006, 0.7);
      const k = clamp(Math.abs(state.speedMs) / 70, 0, 1);
      if (!off) {
        box(state.rpm > 5500 ? cab.red : cab.led, -0.36, 0.946, -0.674, 0.02 + k * 0.24, 0.007, 0.004, 2.0);
        for (const x of [-0.45, -0.27]) box(cab.led, x, 0.985, -0.674, 0.04, 0.004, 0.004, 1.2);
      }
      // широкий экран развёрнут к водителю, рядом узкая сенсорная панель
      turned(cab.gloss, 0.03, 0.915, -0.66, -0.32, 0.36, 0.155, 0.03);
      turned(cab.screen, 0.025, 0.915, -0.642, -0.32, 0.34, 0.135, 0.006, off ? 0.05 : 0.9);
      if (!off) turned(cab.red, -0.04, 0.915, -0.655, -0.32, 0.07, 0.05, 0.004, 0.8);
      turned(cab.gloss, 0.02, 0.775, -0.60, -0.32, 0.25, 0.065, 0.02);
      turned(cab.led, 0.015, 0.775, -0.586, -0.32, 0.20, 0.008, 0.004, off ? 0.1 : 1.0);
      // высокий тоннель с оранжево-красной «ручкой-барьером» и селектором-«кораблём»
      box(cab.gloss, 0.03, 0.55, -0.32, 0.27, 0.22, 0.62);
      bar(cab.accent, [-0.13, 0.62, 0.05], [-0.13, 0.75, -0.62], 0.035, 0.03);
      box(cab.metal, 0.02, 0.69, -0.33, 0.07, 0.035, 0.11);
      box(cab.gloss, 0.02, 0.72, -0.31, 0.045, 0.03, 0.07);
      box(cab.red, 0.02, 0.74, -0.31, 0.015, 0.006, 0.03);
      for (const e of [-1, 1]) {
        bar(cab.soft, [e*0.82, 0.88, -0.92], [e*0.60, 1.47, -0.22], 0.065, 0.065);
        bar(cab.soft, [e*0.84, 0.88, -0.92], [e*0.84, 0.86, 0.75], 0.07, 0.09);
        bar(cab.accent, [e*0.795, 0.81, -0.75], [e*0.795, 0.79, 0.2], 0.012, 0.02);
        box(cab.gloss, e*0.93, 0.955, -0.74, 0.13, 0.065, 0.07);
        box(cab.paint, e*0.93, 0.995, -0.74, 0.14, 0.025, 0.08);
      }
      box(cab.accent, 0.40, 0.62, 0.02, 0.42, 0.10, 0.45);             // сиденье пассажира
      bar(cab.accent, [0.40, 0.62, 0.30], [0.40, 1.08, 0.46], 0.40, 0.10);
      box(cab.soft, 0, 1.47, -0.22, 1.3, 0.07, 0.12);
      box(cab.gloss, -0.02, 1.405, -0.34, 0.13, 0.038, 0.02);
      // приплюснутый сверху и снизу руль с лепестками
      const hub = mat4.mul(carM, mat4.mul(mat4.tr(-0.36, 0.835, -0.42), mat4.mul(mat4.rx(-0.25), mat4.rz(-state.steer * 1.7))));
      const part = (mesh, a, b, w, d) => drawMesh(mesh, mat4.mul(hub, beam(a, b, w, d)), true, 1.0);
      const N = 26, pt = i => { const t = i / N * Math.PI * 2; return [Math.sin(t) * 0.178, clamp(Math.cos(t) * 0.17, -0.118, 0.122), 0]; };
      for (let i = 0; i < N; i++) part(cab.leather, pt(i), pt(i + 1), 0.033, 0.033);
      for (const e of [-1, 1]) {
        part(cab.gloss, [e*0.175, 0.01, 0], [e*0.05, -0.005, 0], 0.048, 0.022);
        part(cab.gloss, [e*0.05, -0.04, 0], [e*0.085, -0.118, 0], 0.025, 0.018);
        part(cab.metal, [e*0.13, 0.025, -0.035], [e*0.145, 0.09, -0.035], 0.022, 0.008);
        part(cab.metal, [e*0.085, 0.004, 0.014], [e*0.125, 0.008, 0.014], 0.022, 0.006);
      }
      part(cab.soft, [0, -0.052, 0.008], [0, 0.038, 0.008], 0.115, 0.035);
      part(cab.metal, [-0.018, -0.004, 0.03], [0.018, -0.004, 0.03], 0.02, 0.005);
      part(cab.red, [0, 0.102, 0.018], [0, 0.14, 0.018], 0.012, 0.012);
    }

    // ==================== ФОТО САЛОНА UNI-V ====================
    const cabImg = new Image(); cabImg.src = "data:image/jpeg;base64,"+A["salon.jpg"]+"";
    const wheelImg = new Image(); wheelImg.src = "data:image/png;base64,"+A["wheel.png"]+"";
    const cabCanvas = document.createElement("canvas");
    cabCanvas.style.cssText = "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;display:none;z-index:2";
    fxCanvas.after(cabCanvas);
    const cabView = { s: 1, ox: 0, oy: 0, key: "" };
    // координаты контуров заданы в пикселях фото 1620x1080
    const GLASS = [
      [[193,105],[215,94],[740,95],[752,112],[768,160],[790,180],[783,235],[800,253],[935,258],[940,268],[962,268],[968,258],[1108,255],[1126,235],[1126,185],[1118,168],[1140,150],[1172,108],[1595,122],[1606,135],[1590,160],[1322,478],[1300,492],[1240,492],[960,484],[800,483],[600,482],[500,489],[420,493],[395,484],[370,455],[200,135]],
      [[0,195],[40,237],[100,302],[160,372],[203,424],[150,414],[110,397],[0,400]],
      [[172,423],[204,425],[202,536],[187,540],[192,465]],
      [[0,556],[95,552],[170,543],[0,578]],
      [[1620,300],[1516,420],[1516,534],[1523,534],[1524,445],[1565,420],[1620,405]]
    ];
    const KEEP = [];
    function updateCockpit() {
      const show = state.started && state.camIdx === 2 && cabImg.complete && cabImg.naturalWidth > 0;
      cabCanvas.style.display = show ? "block" : "none";
      if (!show) return;

      const W = window.innerWidth, H = window.innerHeight;
      const off = state.eng === "off";
      const tall = H > W;
      // горизонтально фото заполняет весь экран; вертикально видно руль и мультимедиа
      const s = tall ? W / 900 : Math.max(W / 1620, H / 1080);
      const ox = tall ? W / 2 - 700 * s : (W - 1620 * s) / 2;
      const oy = tall ? H * 0.17 : (H - 1080 * s) / 2;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      Object.assign(cabView, { s, ox, oy });
      if (cabCanvas.width !== Math.round(W * dpr) || cabCanvas.height !== Math.round(H * dpr)) {
        cabCanvas.width = Math.round(W * dpr);
        cabCanvas.height = Math.round(H * dpr);
      }
      const c = cabCanvas.getContext("2d");
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, W, H);
      c.setTransform(dpr * s, 0, 0, dpr * s, dpr * ox, dpr * oy);
      c.drawImage(cabImg, 0, 0, 1620, 1080);

      const path = pts => {
        c.beginPath();
        pts.forEach(([x, y], i) => i ? c.lineTo(x, y) : c.moveTo(x, y));
        c.closePath();
      };
      // Reveal the live 3D road through windshield and side windows.
      c.globalCompositeOperation = "destination-out";
      for (const g of GLASS) { path(g); c.fill(); }
      c.globalCompositeOperation = "source-over";
      for (const k of KEEP) {
        c.save(); path(k); c.clip(); c.drawImage(cabImg, 0, 0, 1620, 1080); c.restore();
      }

      // живые цифры на приборке (под рулём, чтобы обод их перекрывал)
      const kmh = Math.round(Math.abs(state.speedMs || 0) * 3.6);
      c.textAlign = "center";
      c.fillStyle = "#f5f7f8"; c.font = "700 40px Arial";
      c.fillText(String(kmh), 593, 596);
      c.font = "600 13px Arial"; c.fillText("km/h", 593, 609);
      c.font = "700 20px Arial";
      c.fillText(off ? "P" : (state.speedMs < -0.05 ? "R" : "D" + (state.gear || 1)), 593, 636);
      if (off) { c.fillStyle = "rgba(2,3,5,0.93)"; c.fillRect(806, 546, 292, 140); }

      // крутится только сам руль, панель остаётся на месте
      c.save();
      c.translate(542, 750);
      c.rotate(clamp(state.steer || 0, -1, 1) * 0.6);
      c.drawImage(wheelImg, 283 - 542, 495 - 750);
      c.restore();

      // вертикальный экран: закрываем крышу и пол под фото
      if (tall) {
        c.setTransform(dpr, 0, 0, dpr, 0, 0);
        c.fillStyle = "#08080a";
        c.fillRect(0, 0, W, oy + 1);
        c.fillRect(0, oy + 1080 * s - 1, W, H);
      }
    }

    // ==================== УЧАСТКИ АВТОМАГИСТРАЛИ ====================
    // круг 2 км: лес, город, мосты, лес, тоннель, лес
    const ZONE_LEN = 2800;
    const zonePos = d => ((d % ZONE_LEN) + ZONE_LEN) % ZONE_LEN;
    const zoneAt = d => { const m = zonePos(d);
      return m < 550 ? "forest" : m < 700 ? "bridge" : m < 1100 ? "fields" : m < 1250 ? "bridge" : m < 1400 ? "fields"
        : m < 1500 ? "forest" : m < 2000 ? "tunnel" : m < 2100 ? "forest" : m < 2650 ? "city" : "bridge"; };
    const ZONE_NAMES = ["ZONE 1 · GREEN HIGHWAY", "ZONE 2 · COUNTRYSIDE", "ZONE 3 · TUNNEL RUN", "ZONE 4 · NIGHT EXPRESS"];
    const ZONE_SIGNS = ["A8  München  42 km", "A8  Ausfahrt Rosenheim  2 km", "Tunnel  Licht einschalten", "A9  Nürnberg  118 km"];
    const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
    const mixed = {};
    function mixTime() {
      const m = zonePos(state.roadZ), k = smooth(1900, 2200, m) * (1 - smooth(2620, 2800, m));
      const base = TIMES[state.timeIdx], night = TIMES.find(t => t.isNight > 0.2) || base;
      state.nightK = k;
      if (k <= 0.001 || base === night) return base;
      for (const key in base) {
        const x = base[key], y = night[key];
        mixed[key] = typeof x === "number" ? x + (y - x) * k : Array.isArray(x) ? x.map((v, i) => v + (y[i] - v) * k) : k < 0.5 ? x : y;
      }
      return mixed;
    }
    let hw = null;
    function buildHighway() {
      const mk = f => { const m = new MB(); f(m); return m.up(); };
      const con = [0.36,0.36,0.34,1], dark = [0.13,0.14,0.15,1], steel = [0.5,0.53,0.56,1], win = [1.0,0.82,0.5,1];
      // башни: бетон и ряды окон на стороне, обращённой к дороге
      const tower = (w, h, col) => mk(m => {
        m.box(0, h / 2, 0, w, h, w, col, 4);
        for (let y = 2; y < h - 1; y += 2.6) {
          for (const x of [-w / 2 - 0.03, w / 2 + 0.03]) m.box(x, y, 0, 0.05, 1.1, w * 0.82, [0.1,0.16,0.22,1], 2);
          m.box(0, y, w / 2 + 0.03, w * 0.82, 1.1, 0.05, [0.1,0.16,0.22,1], 2);
        }
      });
      const lit = (w, h) => mk(m => { for (let y = 4.6; y < h - 1; y += 7.8) for (const x of [-w / 2 - 0.07, w / 2 + 0.07]) m.box(x, y, -w * 0.18, 0.02, 0.9, w * 0.3, win, 5); });
      return {
        towers: [[7, 18, [0.42,0.40,0.37,1]], [6, 27, [0.22,0.27,0.33,1]], [9, 12, [0.46,0.30,0.22,1]]].map(([w, h, c]) => ({ a: tower(w, h, c), b: lit(w, h) })),
        tunnel: mk(m => {
          m.box(-7.3, 3, 0, 0.6, 6, 10, con, 4); m.box(7.3, 3, 0, 0.6, 6, 10, con, 4);
          m.box(0, 6.25, 0, 15.2, 0.5, 10, dark, 4);
          for (const x of [-6.96, 6.96]) m.box(x, 1.0, 0, 0.05, 0.7, 10, [0.7,0.7,0.66,1], 4);
        }),
        tunnelLamp: mk(m => { for (const x of [-3, 3]) m.box(x, 5.95, 0, 0.35, 0.08, 3.2, [1.0,0.8,0.45,1], 5); }),
        portal: mk(m => {
          m.box(-9.6, 3.6, 0, 4.2, 7.2, 1.2, con, 4); m.box(9.6, 3.6, 0, 4.2, 7.2, 1.2, con, 4);
          m.box(0, 7.4, 0, 23.4, 2.4, 1.2, con, 4); m.box(0, 6.35, 0.65, 15, 0.22, 0.1, [1.0,0.75,0.1,1], 4);
        }),
        overpass: mk(m => {
          m.box(-5, 7.2, 0, 44, 0.9, 7, con, 4);
          for (const z of [-3.4, 3.4]) m.box(-5, 8.1, z, 44, 0.9, 0.2, steel, 3);
          for (const x of [-21.5, -7, 8.2]) m.box(x, 3.4, 0, 0.9, 6.8, 2.2, con, 4);
        }),
        pylon: mk(m => {
          for (const x of [-7.1, 7.6]) m.box(x, 8, 0, 0.8, 16, 0.8, [0.55,0.12,0.08,1], 1);
          m.box(0.25, 15.2, 0, 15.4, 0.9, 0.8, [0.55,0.12,0.08,1], 1);
          for (const x of [-7.1, 7.6]) for (const e of [-1, 1]) for (let i = 1; i <= 4; i++) m.box(x, 14 - i * 2.6, e * i * 4, 0.08, 2.8, 0.08, steel, 3);
        }),
        sign: mk(m => {
          m.box(0, 1.6, 0, 0.12, 3.2, 0.12, steel, 3);
          m.box(0, 3.5, 0, 1.7, 1.1, 0.1, [0.03,0.22,0.55,1], 1);
          m.box(0, 3.68, 0.06, 1.3, 0.14, 0.02, [0.9,0.9,0.9,1], 4); m.box(-0.2, 3.34, 0.06, 0.9, 0.14, 0.02, [0.9,0.9,0.9,1], 4);
        })
      };
    }
    function drawHighway(tp) {
      hw = hw || buildHighway();
      const D = state.roadZ, far = state.qIdx ? 250 : 170, night = tp.isNight > 0.2;
      // все объекты привязаны к пройденному пути, поэтому участки плавно набегают издалека
      const each = (step, fn) => { for (let k = Math.ceil((D - 30) / step); k * step < D + far; k++) fn(k * step, D - k * step, k); };
      each(22, (d, z, k) => {
        if (zoneAt(d) !== "city") return;
        const h = Math.abs(Math.sin(k * 12.9898) * 43758.5453) % 1;
        const t = hw.towers[Math.floor(h * 3)], u = hw.towers[(Math.floor(h * 3) + 1) % 3];
        for (const [b, x, dz] of [[t, -29 - h * 6, 0], [u, -42 - h * 8, 11]]) {
          const m = mat4.tr(x, -2, z - dz);
          drawMesh(b.a, m, true, 1.0); drawMesh(b.b, m, true, night ? 3.0 : 0.7);
        }
      });
      each(10, (d, z) => {
        if (zoneAt(d) !== "tunnel") return;
        drawMesh(hw.tunnel, mat4.tr(0, 0, z), true, 1.0);
        drawMesh(hw.tunnelLamp, mat4.tr(0, 0, z), true, 4.0);
        if (zoneAt(d - 10) !== "tunnel" || zoneAt(d + 10) !== "tunnel") drawMesh(hw.portal, mat4.tr(0, 0, z), true, 1.0);
      });
      each(55, (d, z, k) => { if (zoneAt(d) === "bridge") drawMesh(k % 3 === 0 ? hw.overpass : hw.pylon, mat4.tr(0, 0, z), true, 1.0); });
      each(170, (d, z) => { if (zoneAt(d) !== "tunnel") drawMesh(hw.sign, mat4.tr(7.0, 0, z), true, 1.0); });
      const now = "";
      if (state.started && now !== state.zoneAhead) {
        if (state.zoneAhead) { const t = { city: "Впереди город", bridge: "Впереди мосты", tunnel: "Впереди тоннель" }[now]; if (t) toast(t + " • 140 м"); }
        state.zoneAhead = now;
      }
    }

    // ==================== НЕОН И МОКРЫЕ ОТРАЖЕНИЯ ====================
    let glowFx = null;
    function drawNeonAndRain(tp) {
      if (!glowFx) {
        const strip = col => { const m = new MB(); for (const x of [6.42, -6.72]) m.box(x, 0.78, 0, 0.07, 0.09, 7, col, 5); return m.up(); };
        const streak = col => { const m = new MB();
          for (let i = 0; i < 16; i++) { const h = Math.abs(Math.sin(i * 12.9898) * 43758.5453) % 1;
            m.box((h - 0.5) * 0.14, 0, i * 0.36 + h * 0.12, (0.09 + h * 0.16) * (1 - i / 22), 0.004, 0.07 + h * 0.1, col, 5); }
          return m.up(); };
        glowFx = { cyan: strip([0.05, 0.85, 1.0, 1]), pink: strip([1.0, 0.08, 0.65, 1]),
          sc: streak([0.05, 0.8, 1.0, 1]), sp: streak([1.0, 0.1, 0.6, 1]), red: streak([1.0, 0.05, 0.02, 1]), white: streak([1.0, 0.9, 0.7, 1]),
          under: flat([[-2.6, 0.6], [-2.0, 1.25], [2.0, 1.25], [2.6, 0.6]], [0.05, 0.8, 1.0, 1], 5) };
      }
      const night = tp.isNight > 0.35, rain = tp.wetness > 0.7, D = state.roadZ;
      if (night) {
        for (let k = Math.ceil((D - 30) / 11); k * 11 < D + (state.qIdx ? 190 : 120); k++) {
          const d = k * 11, z = D - d, pink = Math.floor(d / 110) % 2;
          if (zoneAt(d) === "tunnel") continue;
          drawMesh(pink ? glowFx.pink : glowFx.cyan, mat4.tr(0, 0, z), true, 3.5);
        }
        // неоновая подсветка днища
        if (state.lampsOn()) for (let i = 0; i < 4; i++)
          drawBlend(glowFx.under, mat4.mul(mat4.tr(state.carX, 0.028 + i * 0.001, 0), mat4.sc(1.05 - i * 0.14, 1, 1.05 - i * 0.08)), true, 1.0, 0.035, true);
      }
      if (rain) {
        if (state.trafficOn) for (const tc of traffic) {
          if (tc.z < -80 || tc.z > 20) continue;
          const own = tc.dir < 0, len = halfLen(tc.type);
          if (tc.z > -32) {
            // зеркальная копия машины на мокром асфальте
            gl.depthFunc(gl.GREATER);
            drawBlend(meshes.vehicles[tc.type], mat4.mul(mat4.tr(tc.x, 0.03, tc.z), mat4.mul(mat4.sc(1, -1, 1), mat4.ry(own ? 0 : Math.PI))), true, 2.2, 0.16, false);
            gl.depthFunc(gl.LESS);
          }
        }
        // в дождь отражается и сам автомобиль, даже запасной без модели
        const car = state.car ? [car20.mesh || meshes.body] : realCar.ready ? [realCar.body, realCar.taillights, realCar.headlights] : [meshes.vehicles[0]];
        const mir = mat4.mul(mat4.tr(state.carX, 0.035, 0), mat4.mul(mat4.sc(1, -1, 1), mat4.ry(state.yaw + (state.car && car20.mesh && car20.turned ? Math.PI : 0))));
        if (state.camIdx !== 2) {
          gl.depthFunc(gl.GREATER);
          car.forEach((mesh, i) => drawBlend(mesh, mir, true, i && state.lampsOn() ? 4.0 : 1.0, i ? 0.5 : 0.2, false));
          gl.depthFunc(gl.LESS);
        }
      }
    }

    // ==================== ОЧКИ И ИНТЕРФЕЙС ====================
    const css = document.createElement("style");
    css.textContent = `#score-hud{position:fixed;z-index:20;left:10px;top:calc(92px + env(safe-area-inset-top,0px));color:#fff;font:700 11px/1.5 system-ui;background:rgba(20,22,28,.45);border-radius:12px;padding:7px 10px;min-width:104px;pointer-events:none;display:none}
      #score-hud b{font-size:20px;display:block}#nitro{height:5px;margin-top:4px;border-radius:3px;background:rgba(255,255,255,.2)}#nitro i{display:block;height:100%;width:0;border-radius:3px;background:#39d8ff}
      .banner{position:fixed;z-index:21;left:50%;transform:translateX(-50%);pointer-events:none;opacity:0;white-space:nowrap;font-family:system-ui;font-weight:900}
      #popup{top:40%;font-size:24px;color:#ffd34d;text-shadow:0 2px 10px #000}#popup.go{animation:pop 1s ease-out}
      #de-sign{top:33%;font-size:14px;color:#fff;background:#0a4ea3;border:2px solid #fff;border-radius:6px;padding:7px 14px}#de-sign.go{animation:sign 4s}
      #hit{position:fixed;inset:0;z-index:19;pointer-events:none;box-shadow:inset 0 0 90px 30px #ff2a1a;opacity:0}#hit.go{animation:hit .6s ease-out}
      @keyframes pop{0%{opacity:0;transform:translateX(-50%) scale(.5)}15%{opacity:1;transform:translateX(-50%) scale(1.2)}30%{transform:translateX(-50%) scale(1)}75%{opacity:1}100%{opacity:0;transform:translate(-50%,-40px)}}
      @keyframes sign{0%,100%{opacity:0}10%,85%{opacity:1}}@keyframes hit{0%{opacity:1}100%{opacity:0}}
      @media (orientation:landscape) and (max-height:600px){#score-hud{left:92px;top:62px}}`;
    document.head.appendChild(css);
    const el = (id, cls, html) => { const d = document.createElement("div"); d.id = id; d.className = cls; d.innerHTML = html; document.body.appendChild(d); return d; };
    const hud = el("score-hud", "", '<b id="sc">0</b><span id="sc-info"></span><div id="nitro"><i></i></div><span id="nitro-t">NITRO · SPORT+</span>');
    const popup = el("popup", "banner", ""), deSign = el("de-sign", "banner", ""); el("hit", "", "");
    const replay = (node, text) => { if (text) node.textContent = text; node.classList.remove("go"); void node.offsetWidth; node.classList.add("go"); };
    try { state.bestScore = +localStorage.getItem("strada-best") || 0; } catch (_) { state.bestScore = 0; }
    Object.assign(state, { nitro: 0, dist: 0, score: 0 });
    function addScore(points, label, nitro) {
      state.score += points;
      state.nitro = Math.min(1, state.nitro + nitro);
      if (label) replay(popup, label + "  +" + points);
    }
    function updateHud(dt) {
      const live = state.started && !state.parked;
      hud.style.display = state.started ? "block" : "none";
      if (!live) return;
      const kmh = state.speedMs * 3.6;
      state.dist += Math.max(0, state.speedMs) * dt;
      // бонус за скорость: выше 120 км/ч
      if (kmh > 120) { state.speedPts = (state.speedPts || 0) + (kmh - 100) * dt * 0.5; const n = Math.floor(state.speedPts); state.speedPts -= n; state.score += n; }
      if (state.boosting && state.nitro > 0) state.nitro = Math.max(0, state.nitro - dt * 0.22);
      const combo = performance.now() - (state.comboAt || -1e9) < 6000 ? state.combo || 0 : 0;
      const zone = Math.floor(zonePos(state.roadZ) / 700);
      if (zone !== state.zone) { state.zone = zone; replay(deSign, ZONE_SIGNS[zone]); replay(popup, ZONE_NAMES[zone]); }
      state.hudT = (state.hudT || 0) - dt;
      if (state.hudT > 0) return;
      state.hudT = 0.1;
      if (state.score > state.bestScore) { state.bestScore = state.score; try { localStorage.setItem("strada-best", state.score); } catch (_) {} }
      hud.querySelector("#sc").textContent = state.score;
      hud.querySelector("#sc-info").innerHTML = "BEST " + state.bestScore + "<br>" + (state.dist / 1000).toFixed(2) + " км · COMBO x" + combo;
      hud.querySelector("#nitro i").style.width = Math.round(state.nitro * 100) + "%";
    }

    let lotMesh = null;
    function buildLot() {
      const m = new MB(), line = [0.75, 0.76, 0.74, 1];
      m.box(0, -0.12, 0, 90, 0.2, 110, [0.07, 0.075, 0.08, 1], 4);
      for (const z of [0, 13]) for (let i = -5; i <= 5; i++) m.box(i * 3 - 1.5, -0.012, z, 0.12, 0.02, 5.6, line, 4);
      for (const z of [2.9, 15.9]) m.box(-1.5, 0.06, z, 33, 0.14, 0.25, [0.45, 0.45, 0.43, 1], 4);
      for (let z = -8; z > -40; z -= 5) m.box(0, -0.012, z, 0.16, 0.02, 2.4, [0.9, 0.68, 0.1, 1], 4);
      return m.up();
    }
    function setClip(a, b) { gl.uniform1f(U.uClipMin, a); gl.uniform1f(U.uClipMax, b); }
    function drawLot(tp) {
      setClip(state.lotZ - 30, 1e6);
      lotMesh = lotMesh || buildLot();
      const o = state.lotZ, v = meshes.vehicles;
      drawMesh(lotMesh, mat4.tr(0, 0, o), false, 1.0);
      [[-9,0],[-6,0],[-3,0],[6,0],[9,0],[-6,13],[0,13],[6,13],[12,13]].forEach(([x, z]) => drawShadow(mat4.tr(x, 0.004, z + o), false));
      [[-9,0],[-6,0],[-3,0],[6,0],[9,0],[-6,13],[0,13],[6,13],[12,13]].forEach(([x, z], i) =>
        drawMesh(v[[0, 1, 2, 4, 5][i % 5]], mat4.mul(mat4.tr(x, 0.02, z + o), mat4.ry(z ? Math.PI : 0)), false, 1.0));
      for (const x of [-17, 17]) for (const z of [-24, -6, 12])
        drawMesh(meshes.lamp, mat4.tr(x, 0, z + o), false, tp.isNight > 0.2 ? 5.0 : 1.0);
      for (let i = -4; i <= 4; i++) {
        drawMesh(meshes.pine, mat4.tr(i * 5, 0, 22 + o), false, 1.0);
        drawMesh(meshes.canopyA, mat4.tr(-23, 0, i * 8 + o), false, 1.0);
        drawMesh(meshes.pine, mat4.tr(23, 0, i * 8 + o), false, 1.0);
      }
    }
    function leaveLot() {
      Object.assign(state, { parked: false, leaving: false, lotTail: true });
      updateDensity(true);
      toast("Вы на трассе");
    }

    function tick(now) {
      const dt = Math.min((now - lastT) * 0.001, 0.05);
      lastT = now; elapsed += dt;

      state.fpsAcc += dt; state.fpsFrames++;
      if (state.fpsAcc >= 0.45) {
        state.fpsDisp = Math.round(state.fpsFrames / state.fpsAcc);
        elFps.textContent = state.fpsDisp + " FPS";
        state.fpsAcc = 0; state.fpsFrames = 0;
      }

      const gas = (keys.KeyW || keys.ArrowUp || touch.g) ? 1 : 0;
      const brake = (keys.KeyS || keys.ArrowDown || touch.b) ? 1 : 0;
      const sL = (keys.KeyA || keys.ArrowLeft || touch.l) ? 1 : 0;
      const sR = (keys.KeyD || keys.ArrowRight || touch.r) ? 1 : 0;
      const boost = !!(keys.ShiftLeft || keys.ShiftRight || touch.s);
      const drift = !!(keys.Space || touch.d);

      if (state.started) {
        const t = (now - (state.engAt || now)) / 1000;
        if (state.eng === "starting" && t > state.coldLen - 1.2) { state.eng = "on"; sound.stopCold(); }
      }
      const ready = state.eng === "on" || (state.eng === "starting" && (now - state.engAt) > 3000);
      const throttle = gas && ready ? 1 : 0;
      const label = state.eng === "off" ? "ENGINE\nSTART" : "ENGINE\nSTOP";
      if (bEngine.textContent !== label) bEngine.textContent = label;

      if (!state.started) {
        // Serene cinematic autopilot cruise on the start screen
        state.speedMs = lerp(state.speedMs, 17.5, dt * 1.4);
        state.carX = lerp(state.carX, Math.sin(elapsed * 0.25) * 0.45, dt * 1.5);
        state.yaw = lerp(state.yaw, -Math.cos(elapsed * 0.25) * 0.015, dt * 2.0);
      } else if (state.parked) {
        state.lotTail = false;
        if (ready && (throttle || brake) && !state.leaving) { state.eng = "on"; state.leaving = true; state.camIdx = state.camIdx === 2 ? 2 : 0; sound.stopCold(); }
        if (state.leaving) {
          const v = state.speedMs;
          state.speedMs = throttle ? Math.min(8, v + (v < 0 ? 9 : 3) * dt)
            : brake && ready ? Math.max(-4, v - (v > 0 ? 9 : 2.5) * dt)
            : v - Math.sign(v) * Math.min(Math.abs(v), 2 * dt);
        } else state.speedMs = 0;
        state.lotZ = Math.max(-6, state.lotZ + state.speedMs * dt);
        if (state.lotZ <= -6 && state.speedMs < 0) state.speedMs = 0;
        state.braking = !!brake && state.speedMs > 0.5;
        // у выезда машина сама встаёт в свою полосу
        if (state.lotZ > 12 && state.speedMs > 0) state.carX = lerp(state.carX, 1.85, Math.min(1, dt * state.speedMs * 0.14));
        if (state.lotZ > 36) leaveLot();
      } else {
        // парковка остаётся позади и уезжает вместе с дорогой
        if (state.lotTail) { state.lotZ += state.speedMs * dt; if (state.lotZ > 75 || state.lotZ < 30) state.lotTail = false; }
        const bs = sR - sL;
        state.steer = lerp(state.steer, (state.gyro && bs === 0) ? state.gyroSteer : bs, dt * 5.0);
        state.boosting = boost && (gas || state.speedMs > 9);
        const maxMs = state.car ? 59.8 : state.boosting ? 59 : 57; // 2.0T: 215 км/ч
        // Launch Control: стоим, держим тормоз и газ, потом отпускаем тормоз
        const wasLaunch = state.launch;
        state.launch = !!(throttle && brake && Math.abs(state.speedMs) < 3);
        if (wasLaunch && !state.launch && throttle) { state.launchT = 3; state.flame = 0.4; haptic(60); if (sound.sport) sound.bang("long"); toast("СТАРТ!"); }
        if (!wasLaunch && state.launch) toast("LAUNCH CONTROL • отпустите тормоз");
        if (!throttle) state.launchT = 0;
        state.launchT = Math.max(0, (state.launchT || 0) - dt);
        if (state.launch) {
          state.speedMs = 0;
        } else if (throttle && state.speedMs < 0) {
          state.speedMs = Math.min(0, state.speedMs + 14 * dt);
        } else if (brake && ready && !throttle && state.speedMs <= 0.3) {
          // задний ход: держим тормоз на месте
          state.speedMs = Math.max(-7, state.speedMs - 3.5 * dt);
        } else if (state.speedMs < 0) {
          state.speedMs = Math.min(0, state.speedMs + (brake ? 14 : 2.5) * dt);
        } else if (throttle) {
          // UNI-V 2.0T: 1505 кг, 171 кВт (233 л.с.), около 150 кВт на колёсах
          const v = state.speedMs, M = state.car ? 1505 : 1500;
          const power = (state.car ? 150000 * (0.8 + 0.2 * (state.spool || 0)) : 124000) * (state.boosting ? (state.nitro > 0 ? 1.3 : 1.05) : 1) * (state.launchT > 0 ? 1.08 : 1);
          // внизу разгон ограничен сцеплением передних колёс (~0,5 g)
          const drive = Math.min(M * 5.0, power / Math.max(v, 1)) * ((state.shiftT || 0) > 0 ? 0.15 : 1);
          state.speedMs = Math.min(maxMs, v + (drive - 0.38 * v * v - 180) / M * dt);
        } else if (brake) {
          // торможение около 1 g: со 100 км/ч до нуля примерно 40 м
          state.speedMs = Math.max(0, state.speedMs - (9.6 + 0.38 * state.speedMs * state.speedMs / 1500) * dt);
        } else {
          // накат: воздух, качение и торможение двигателем
          state.speedMs = Math.max(0, state.speedMs - (0.55 + 0.38 * state.speedMs * state.speedMs / 1500) * dt);
        }
        state.braking = brake > 0 && state.speedMs > 0.8;
        state.drifting = drift && Math.abs(state.steer) > 0.14 && state.speedMs > 9;
        const lat = (state.drifting ? 12.2 : 8.4) * clamp(state.speedMs / 15, 0.28, 1.15);
        state.carVx = lerp(state.carVx, state.steer * lat, dt * (state.drifting ? 2.0 : 2.8));
        state.carX = clamp(state.carX + state.carVx * dt, -5.3, 5.3);
        // Subtle barrier scrape pushback if hitting guardrail
        if (Math.abs(state.carX) > 5.26) state.speedMs *= (1 - dt * 0.85);
        // нос поворачивается чуть раньше, чем машина смещается
        state.yaw = lerp(state.yaw, -state.carVx * (state.drifting ? 0.040 : 0.016) - state.steer * 0.045 * clamp(state.speedMs / 20, 0, 1), dt * 6.0);
        // Подвеска: пружина с демпфером — кузов кренится, приседает и "клюёт" с инерцией
        const h = Math.max(dt, 0.001);
        const ax = (state.carVx - (state.prevVx || 0)) / h, az = (state.speedMs - (state.prevSpeed || 0)) / h;
        state.prevVx = state.carVx; state.prevSpeed = state.speedMs;
        state.accX = lerp(state.accX || 0, clamp(ax, -14, 14), dt * 10);
        state.accZ = lerp(state.accZ || 0, clamp(az, -28, 10), dt * 10);
        const rollT = clamp(state.accX * 0.0032 + state.steer * clamp(state.speedMs / 30, 0, 1) * 0.028, -0.06, 0.06);
        const pitchT = clamp(state.accZ * (state.accZ > 0 ? 0.0065 : 0.0034), -0.045, 0.028);
        const spring = (pos, vel, target) => {
          state[vel] = (state[vel] || 0) + ((target - state[pos]) * 46 - (state[vel] || 0) * 8.2) * dt;
          state[pos] += state[vel] * dt;
        };
        state.heave = state.heave || 0;
        spring("roll", "rollV", rollT);
        spring("pitch", "pitchV", pitchT);
        // лёгкие толчки на стыках дороги
        if (Math.floor(state.roadZ / 24) !== state.joint) { state.joint = Math.floor(state.roadZ / 24); state.heaveV = (state.heaveV || 0) - 0.09 * clamp(state.speedMs / 40, 0, 1); }
        spring("heave", "heaveV", -Math.abs(state.accZ) * 0.0006);
      }

      // Турбина: раскручивается под газом, быстро сбрасывает давление
      const spoolT = !state.car ? 0 : state.launch && !state.parked ? 1 : throttle && !(state.shiftT > 0) ? clamp((state.rpm - 1200) / 2000, 0, 1) : 0;
      if (state.prevThr && !throttle && (state.spool || 0) > 0.55) sound.blowOff(state.spool);
      state.spool = lerp(state.spool || 0, spoolT, Math.min(1, dt * (spoolT > (state.spool || 0) ? 2.6 : 7)));
      elBoost.textContent = (state.spool * 1.2).toFixed(1) + " bar";
      elBoost.style.color = state.spool > 0.85 ? "#ff6a54" : "#f5c678";

      const dz = state.speedMs * dt;
      state.roadZ += dz;
      state.wheelSpin += dz / 0.345;
      const kmh = Math.abs(state.speedMs) * 3.6;
      // отстрел при сбросе газа на скорости
      if (state.prevThr && !throttle && kmh > (sound.sport ? 25 : 70)) backfire();
      state.prevThr = throttle;

      // Update optional traffic
      const tPosFlat = new Float32Array(12);
      const tDirFlat = new Float32Array(4);
      tPosFlat.fill(-999); tDirFlat.fill(0);
      if (state.trafficOn && !state.parked) {
        updateDensity(false);
        for (const tc of traffic) {
          if (tc.dir < 0) {
            // Держим дистанцию до машины впереди (включая игрока)
            let lead = null, gap = 1e9;
            for (const o of traffic) if (o !== tc && o.dir < 0 && Math.abs(o.x - tc.x) < 2 && o.z < tc.z && tc.z - o.z < gap) { gap = tc.z - o.z; lead = o; }
            let want = tc.base;
            if (lead && gap < 22) want = Math.min(want, lead.speed * 0.96);
            if (tc.z > 0 && tc.z < 24 && Math.abs(tc.x - state.carX) < 2.1) want = Math.min(want, state.speedMs * 0.9);
            tc.braking = tc.speed - want > 1.2;
            tc.speed = lerp(tc.speed, want, dt * 1.8);
            // перестроение: сначала секунда поворотника, потом плавный манёвр
            const freeLane = nx => Math.abs(nx) < 3.8 && !(Math.abs(nx - state.carX) < 2.8 && tc.z > -34 && tc.z < 22)
              && !traffic.some(o => o !== tc && o.dir < 0 && (Math.abs(o.lane - nx) < 2 || Math.abs((o.next ?? o.lane) - nx) < 2) && Math.abs(o.z - tc.z) < 20);
            if (tc.next == null && !HEAVY.includes(tc.type) && Math.random() < dt * 0.09) {
              const nx = tc.lane + (Math.random() < 0.5 ? -3.7 : 3.7);
              if (Math.abs(tc.x - tc.lane) < 0.1 && freeLane(nx)) { tc.next = nx; tc.sig = 1.1; }
            }
            if (tc.next != null) {
              tc.sig -= dt;
              if (tc.sig <= 0) { if (freeLane(tc.next)) tc.lane = tc.next; tc.next = null; }
            }
            tc.vx = lerp(tc.vx || 0, clamp((tc.lane - tc.x) * 1.4, -1.7, 1.7), Math.min(1, dt * 3));
            tc.x += tc.vx * dt;
            const prevZ = tc.z;
            tc.z += (state.speedMs - tc.speed) * dt;
            // Обгон: машина ушла из "впереди" в "позади"
            if (state.started && prevZ < 0 && tc.z >= 0 && state.speedMs > 16) {
              const side = tc.x - state.carX, gapX = Math.abs(side);
              if (gapX < 6) sound.whoosh(Math.sign(side), clamp((state.speedMs - tc.speed) / 40, 0, 1));
              if (gapX >= 1.95 && gapX < 3.0) {
                const close = gapX < 2.4;
                state.combo = performance.now() - (state.comboAt || -1e9) < 6000 ? (state.combo || 0) + 1 : 1;
                state.comboAt = performance.now();
                addScore(Math.round(state.speedMs * 3.6 * (close ? 2 : 1)) * state.combo, close ? "CLOSE CALL!" : "NEAR MISS", close ? 0.25 : 0.14);
                haptic(35);
              } else if (gapX < 5) addScore(50, "", 0.03); // бонус за обгон
            }
            // Столкновение с игроком
            const len = halfLen(tc.type) + 2.3;
            if (state.started && Math.abs(tc.x - state.carX) < 1.95 && Math.abs(tc.z) < len) {
              const ahead = tc.z < 0;
              if (ahead && state.speedMs > tc.speed) { state.speedMs = tc.speed * 0.82; state.combo = 0; state.comboAt = -1e9; haptic(60);
                state.impact = 0.5; replay(document.getElementById("hit")); replay(popup, "УДАР!");
                for (let i = 0; i < 18; i++) (state.fxList || (state.fxList = [])).push({ spark: true, t: 0, max: 0.5, x: window.innerWidth * (window.devicePixelRatio > 1 ? 1 : 1) / 2, y: window.innerHeight * 0.62, vx: (Math.random() - 0.5) * 420, vy: -Math.random() * 300 }); }
              tc.z = ahead ? -len : len;
              state.carX = clamp(state.carX + (state.carX >= tc.x ? 1 : -1) * dt * 2.5, -5.3, 5.3);
            }
          } else {
            tc.z += (state.speedMs + tc.speed) * dt;
          }
          if (tc.dir > 0) {
            if (tc.z > 40) tc.z -= 300;
            if (tc.z < -262) tc.z += 290;
          } else if (tc.z > 40) {
            if (!spawnTraffic(tc, -200)) tc.z = 40;
          } else if (tc.z < -262) {
            // игрок сильно отстал: машина вернётся сзади, за пределами кадра
            const busy = traffic.some(o => o !== tc && o.dir < 0 && Math.abs(o.x - tc.x) < 2 && o.z > 24);
            if (state.speedMs < tc.speed && !busy && Math.abs(tc.x - state.carX) > 2.2) tc.z = 39;
            else tc.z = -262;
          }
        }
        // Шейдер рисует отражения для 4 ближайших машин
        traffic.slice().sort((a, b) => Math.abs(a.z) - Math.abs(b.z)).slice(0, 4).forEach((t, i) => {
          tPosFlat.set([t.x, 0, t.z], i * 3); tDirFlat[i] = t.dir;
        });
      }

      const gr = [0, 42, 78, 118, 158, 198, 240, 290];
      let ng = 1; for (let g = 1; g <= 7; g++) if (kmh >= gr[g - 1]) ng = g;
      // вниз переключаем только с запасом, чтобы коробка не прыгала между передачами
      if (ng < state.gear && kmh > gr[state.gear - 1] - 8) ng = state.gear;
      if (state.started && ng > state.gear && state.speedMs > 8) { if ((state.spool || 0) > 0.6) sound.blowOff(state.spool * 0.7); state.shiftT = 0.22; if (!sound.sport) sound.pop(state.boosting); if (sound.sport) setTimeout(() => sound.bang(), 60); haptic(10); if (state.boosting) state.flame = 0.2; }
      state.shiftT = Math.max(0, (state.shiftT || 0) - dt);
      state.gear = ng;
      const gF = clamp((kmh - gr[ng - 1]) / (gr[ng] - gr[ng - 1]), 0, 1);
      state.rpm = lerp(state.rpm, Math.min(7200, kmh < 2 ? 900 : (ng === 1 ? 1100 + gF * 5500 : 3700 + gF * 2900) + (state.boosting ? 300 : 0)), dt * (state.shiftT > 0 ? 14 : 7));

      if (state.launch && !state.parked) {
        state.rpm = 4600 + Math.random() * 500;
        if (sound.sport && now > (state.popAt || 0)) { sound.bang(); state.flame = 0.14; state.popAt = now + 260 + Math.random() * 320; }
      }
      // Замер разгона 0–100
      if (state.started && !state.parked) {
        if (throttle && !brake && state.speedMs > 0 && state.speedMs < 1.5 && state.run == null) state.run = 0;
        if (state.run != null) {
          if (!throttle || brake) { state.run = null; elSprint.style.display = "none"; }
          else {
            state.run += dt;
            elSprint.style.display = "block";
            if (kmh >= 100) {
              const best = Math.min(state.run, state.best || Infinity);
              const record = best === state.run;
              state.best = best; try { localStorage.setItem("best100", best); } catch (_) {}
              elSprint.textContent = "0–100: " + state.run.toFixed(2) + " с" + (record ? "  🏆 рекорд" : "  • лучший " + best.toFixed(2));
              state.run = null; state.sprintHide = now + 5000;
            } else elSprint.textContent = "⏱ " + state.run.toFixed(1) + " с";
          }
        } else if (now > (state.sprintHide || 0)) elSprint.style.display = "none";
      }

      const wingUp = state.wingMode === 1 || (state.wingMode === 0 && kmh >= 85);
      state.wingLift = lerp(state.wingLift, wingUp ? 1 : 0, dt * 4.2);

      const tp = mixTime();
      if (state.started && state.eng !== "off" && ready && (!state.parked || state.eng === "on")) sound.update(state.rpm, throttle && !(state.shiftT > 0) ? 1 : 0, kmh, state.boosting, state.drifting, tp.wetness, tp.rain, state.spool);
      if (state.toastT > 0) { state.toastT -= dt; if (state.toastT <= 0) elToast.classList.remove("show"); }

      // ==================== RENDER PASS 1: HDR SCENE ====================
      const paint = PAINTS[state.paintIdx];
      const asp = fboW / Math.max(1, fboH);
      const speedNorm = clamp(kmh / 245, 0, 1);
      const fov = (50 + clamp((kmh - 65) * 0.065, 0, 14) + (state.boosting ? 4.5 : 0)) * Math.PI / 180;
      // В вертикальном режиме расширяем обзор, чтобы машина помещалась в кадр
      const fovY = asp < 1 ? Math.min(1.45, 2 * Math.atan(Math.tan(fov * 0.5) / Math.pow(asp, 0.6))) : fov;
      const proj = mat4.persp(state.camIdx === 2 && asp < 1 ? 1.2 : fovY, asp, 0.22, 420);

      state.camLagX = lerp(state.camLagX, state.carX, dt * 3.2);
      const roadShake = state.started ? Math.sin(elapsed * 26.0) * 0.001 * speedNorm : 0;

      let camPos, camTgt;
      if (state.camIdx === 3) {
        const r = state.parked ? 7.2 : 5.4;
        camPos = [
          state.carX + Math.sin(state.orbitA) * Math.cos(state.orbitP) * r,
          0.74 + Math.sin(state.orbitP) * r,
          Math.cos(state.orbitA) * Math.cos(state.orbitP) * r
        ];
        camTgt = [state.carX, 0.72, 0];
      } else if (state.camIdx === 2) {
        // Low hood cam
        camPos = [state.carX - 0.36, 1.21 + roadShake, 0.18];
        // горизонт дороги ставим в середину лобового стекла на фото
        const hz = (cabView.oy + 320 * cabView.s) / window.innerHeight;
        const half = Math.tan((asp < 1 ? 1.2 : fovY) / 2);
        camTgt = [state.carX - 0.36 + state.steer * 1.4, camPos[1] - (1 - 2 * hz) * half * 22.18, -22.0];
      } else if (state.camIdx === 1) {
        // Cinematic ultra-low Forza bumper-chase cam
        camPos = [state.camLagX * 0.90, 1.35 + roadShake, 6.2];
        camTgt = [state.carX * 0.96, 0.76, -18.0];
      } else {
        // Iconic Strada Passo Sera low rear hero chase camera!
        camPos = [state.camLagX * 0.89, 2.05 + roadShake, 7.3];
        camTgt = [state.carX * 0.95, 0.86, -18.0];
      }

      // На скорости камера отъезжает и слегка дрожит
      if (state.camIdx < 2 && state.started) {
        state.camPull = lerp(state.camPull || 0, speedNorm + (state.boosting ? 0.25 : 0), dt * 2.5);
        const k = speedNorm * speedNorm * (state.boosting ? 1.7 : 1);
        const jx = (Math.sin(elapsed * 47) + Math.sin(elapsed * 31.7)) * 0.003 * k;
        const jy = (Math.sin(elapsed * 53.3) + Math.sin(elapsed * 39.1)) * 0.002 * k;
        camPos[0] += jx; camPos[1] += jy + state.camPull * 0.2; camPos[2] += state.camPull * 1.6;
        camTgt[0] += jx * 0.5;
      }

      state.impact = Math.max(0, (state.impact || 0) - 0.016);
      const shake = state.started ? clamp((kmh - 80) / 160, 0, 1) + state.impact * 14 : 0;
      camPos = [camPos[0] + (Math.random() - 0.5) * 0.018 * shake, camPos[1] + (Math.random() - 0.5) * 0.014 * shake, camPos[2]];
      const view = mat4.lookAt(camPos, camTgt, [state.parked ? 0 : state.steer * 0.05 * clamp(kmh / 120, 0, 1), 1, 0]);
      const vp = mat4.mul(proj, view);
      const invVP = invertMat4(vp);

      gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFbo);
      gl.viewport(0, 0, fboW, fboH);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      // 3D Scene pass
      gl.enable(gl.DEPTH_TEST);
      gl.useProgram(mainProg);
      gl.uniformMatrix4fv(U.uProj, false, proj);
      gl.uniformMatrix4fv(U.uView, false, view);
      gl.uniform3fv(U.uCamPos, camPos);
      gl.uniform3fv(U.uSunDir, tp.sunDir);
      gl.uniform3fv(U.uSunColor, tp.sunColor);
      gl.uniform3fv(U.uSkyZenith, tp.skyZenith);
      gl.uniform3fv(U.uSkyHorizon, tp.skyHorizon);
      gl.uniform3fv(U.uFogColor, tp.fogColor);
      gl.uniform3fv(U.uGroundBounce, tp.groundBounce);
      gl.uniform1f(U.uFogDensity, tp.fogDensity);
      gl.uniform1f(U.uTime, elapsed);
      gl.uniform1f(U.uWind, tp.wind);
      gl.uniform1f(U.uRoadZ, state.roadZ);
      gl.uniform1f(U.uCurveA, state.curveA);
      gl.uniform1f(U.uCurveB, state.curveB);
      gl.uniform1f(U.uHillA, state.hillA);
      gl.uniform1f(U.uIsNight, tp.isNight);
      gl.uniform1f(U.uWetness, tp.wetness);
      gl.uniform1f(U.uRain, tp.rain);
      gl.uniform1f(U.uHdrScale, activeHdrScale);
      gl.uniform3fv(U.uCarPaint, paint);
      gl.uniform3f(U.uCarPos, state.carX, 0, 0);
      gl.uniform1f(U.uBrake, state.braking ? 1 : 0);
      gl.uniform1f(U.uBoost, state.boosting ? 1 : 0);
      gl.uniform1f(U.uLights, state.lampsOn() ? 1 : 0);
      setClip(-1e6, 1e6);
      gl.uniform3fv(U.uTrafficPos, tPosFlat);
      gl.uniform1fv(U.uTrafficDir, tDirFlat);

      const bindTex = (unit, loc, tex) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(loc, unit); };
      bindTex(0, U.uRoadTex, roadMaps.albedo);
      bindTex(1, U.uRoadNormTex, roadMaps.normal);
      bindTex(2, U.uRockTex, rockTex);
      bindTex(3, U.uFoliageTex, foliageTex);
      bindTex(4, U.uSignTex, signTex);
      bindTex(5, U.uPlateTex, state.car ? plateTex20 : plateTex);
      bindTex(6, U.uBarkTex, barkTex);

      // шоссе начинается там, где кончается парковка
      if (state.parked || state.lotTail) { drawLot(tp); setClip(-1e6, state.lotZ - 30); }
      {
      // Wet alpine mountain road + W-beam guardrails + misty lake + cliff wall
      drawMesh(meshes.road, mat4.id(), true, 1.0);

      // Guardrail vertical steel H-posts every 5m
      const pStep = 5, pOff = state.roadZ % pStep;
      for (let z = 18 + pOff; z > -165; z -= pStep) {
        drawMesh(meshes.post, mat4.tr(-20.7, 0.0, z), true, 1.0);
        drawMesh(meshes.post, mat4.tr( 6.4, 0.0, z), true, 1.0);
      }

      // Dense overarching Passo Sera alpine forest tunnel (canopy beech + spruce!)
      const tStep = 10.5, tOff = state.roadZ % tStep;
      for (let z = 16 + tOff; z > (state.qIdx ? -255 : -150); z -= tStep) {
        const idx = Math.round((z - state.roadZ) / tStep);
        const zn = zoneAt(state.roadZ - z);
        if (zn === "tunnel" || zn === "city" || (zn === "fields" && idx % 4)) continue;
        const h1 = Math.sin(idx * 12.9898) * 43758.5453;
        const r1 = h1 - Math.floor(h1);
        const scR = 0.88 + r1 * 0.48;
        const rot = r1 * Math.PI * 2;
        const rightMesh = (Math.abs(idx) % 3 === 0) ? meshes.pine : ((idx & 1) ? meshes.canopyA : meshes.canopyB);
        drawMesh(rightMesh, mat4.mul(mat4.mul(mat4.tr(12.2 + r1 * 2.0, 0.25, z), mat4.ry(rot)), mat4.sc(scR, scR * 1.12, scR)), true, 1.0);

        // Upper rocky cliff ridge conifers
        drawMesh(meshes.pine, mat4.mul(mat4.tr(18.5 + r1 * 3.0, 3.6, z - 4.5), mat4.sc(scR * 1.18, scR * 1.28, scR * 1.18)), true, 1.0);

        // Left side strategic framing trees opening scenic vistas over the misty alpine lake!
        if (Math.sin(idx * 0.55) > -0.15) {
          const leftMesh = (Math.abs(idx) % 2 === 0) ? meshes.canopyA : meshes.pine;
          drawMesh(leftMesh, mat4.mul(mat4.mul(mat4.tr(-24.0 - r1 * 3.0, -1.4, z - 2.5), mat4.ry(rot + 1.9)), mat4.sc(scR * 0.96, scR * 1.08, scR * 0.96)), true, 1.0);
        }
      }

      // Sculpted mossy granite cliff boulders hugging the right shoulder
      const rStep = 14, rOff = state.roadZ % rStep;
      for (let z = 18 + rOff; z > (state.qIdx ? -220 : -140); z -= rStep) {
        const idx = Math.round((z - state.roadZ) / rStep);
        const s = 0.85 + Math.abs(Math.sin(idx * 2.1)) * 0.65;
        const rm = (idx & 1) ? meshes.rockA : meshes.rockB;
        drawMesh(rm, mat4.mul(mat4.mul(mat4.tr(10.6, 0.0, z), mat4.ry(idx * 1.3)), mat4.sc(s, s * 1.15, s * 1.35)), true, 1.0);
      }

      // European delineator bollards & hairpin warning signs
      const bStep = 14, bOff = state.roadZ % bStep;
      for (let z = 16 + bOff; z > -185; z -= bStep) {
        const bEm = tp.isNight > 0.25 ? 2.8 : 1.1;
        drawMesh(meshes.bollard, mat4.tr(-6.55, 0.5, z), true, bEm);
        drawMesh(meshes.bollard, mat4.tr( 6.35, 0, z), true, bEm);
      }
      const sStep = 78, sOff = state.roadZ % sStep;
      for (let z = -12 + sOff; z > -230; z -= sStep) {
        drawMesh(meshes.sign, mat4.tr(7.6, 0.0, z), true, 1.0);
      }

      // Фонари на разделителе и указатели над полосами
      const lOff = state.roadZ % 36;
      for (let z = 20 + lOff; z > -230; z -= 36) if (zoneAt(state.roadZ - z) !== "tunnel") drawMesh(meshes.lamp, mat4.tr(-6.9, 0, z), true, tp.isNight > 0.2 ? 5.0 : 1.0);
      const gOff = state.roadZ % 240;
      for (let z = -240 + gOff; z < 30; z += 240) if (zoneAt(state.roadZ - z + 40) !== "tunnel") drawMesh(meshes.gantry, mat4.tr(0, 0, z - 40), true, tp.isNight > 0.2 ? 1.8 : 0.8);

      drawHighway(tp);
      if (!state.parked) drawNeonAndRain(tp);

      // Тени под трафиком
      if (state.trafficOn && !state.parked) for (const tc of traffic) if (tc.z > -55 && tc.z < 24) drawShadow(mat4.tr(tc.x, 0.008, tc.z), true);

      // Optional Traffic Cars
      if (state.trafficOn && !state.parked) {
        for (const tc of traffic) {
          if (tc.z > -220 && tc.z < 24) {
            const tm = mat4.mul(mat4.tr(tc.x, 0.02, tc.z), mat4.ry(tc.dir > 0 ? Math.PI : -(tc.vx || 0) / Math.max(tc.speed, 8)));
            drawMesh(meshes.vehicles[tc.type], tm, true, 3.0);
            const side = tc.next != null ? Math.sign(tc.next - tc.x) : Math.abs(tc.vx || 0) > 0.35 ? Math.sign(tc.vx) : 0;
            if (side && performance.now() % 700 < 380) {
              state.blinkMesh = state.blinkMesh || (() => { const b = new MB(); b.box(0, 0, 0, 0.2, 0.13, 0.1, [1.0, 0.45, 0.02, 1], 5); return b.up(); })();
              for (const e of [-1, 1]) drawMesh(state.blinkMesh, mat4.mul(tm, mat4.tr(side * 0.82, HEAVY.includes(tc.type) ? 1.0 : 0.92, e * (halfLen(tc.type) - 0.03))), true, 6.0);
            }
            if (tc.braking) {
              const v = VEHICLES[tc.type][0], big = v === "truck" || v === "bus";
              state.stopMesh = state.stopMesh || (() => { const b = new MB(); for (const x of [-1, 1]) b.box(x, 0, 0, 0.2, 0.1, 0.06, [1.0, 0.03, 0.02, 1], 5); return b.up(); })();
              const y = big ? 0.82 : v === "van" ? 1.05 : v === "suv" ? 1.08 : 0.88;
              drawMesh(state.stopMesh, mat4.mul(tm, mat4.mul(mat4.tr(0, y, halfLen(tc.type) * (big ? 0.985 : 1) - (big ? 0 : 0.02)), mat4.sc(big ? 0.85 : 0.56, 1, 1))), true, 7.0);
            }
          }
        }
      }

      }

      setClip(-1e6, 1e6);
      // Следы шин при дрифте (привязаны к пройденному пути)
      if (!state.parked) {
        const marks = state.marks || (state.marks = []);
        if (state.drifting && state.roadZ - (state.lastMark || 0) > 0.8) {
          state.lastMark = state.roadZ;
          for (const x of [-0.82, 0.82]) marks.push({ x: state.carX + x, rz: state.roadZ });
          if (marks.length > 90) marks.splice(0, marks.length - 90);
        }
        state.skidMesh = state.skidMesh || flat([[-0.5,0.14],[0.5,0.14]], [0,0,0,1], 4);
        for (const k of marks) {
          const z = 1.4 + state.roadZ - k.rz;
          if (z < 30) drawBlend(state.skidMesh, mat4.tr(k.x, 0.014, z), true, 1.0, 0.6, false);
        }
      }

      // Тень и свет фар игрока
      const lightsOn = state.lampsOn();
      bLamp.style.background = lightsOn ? "rgba(255,200,90,.35)" : "";
      drawShadow(mat4.mul(mat4.tr(state.carX, 0.008, 0), mat4.ry(state.yaw)), !state.parked);
      if (lightsOn && state.started) drawBeams(state.carX, !state.parked);

      // Player Changan UNI-V Passo Sera Edition (hide body in Hood cam)
      updateCockpit();
      updateHud(dt);
      sound.setCabin(state.started && state.camIdx === 2);
      sound.setTunnel(state.started && !state.parked && zoneAt(state.roadZ) === "tunnel");

      if (state.camIdx !== 2) {
        const carM = mat4.mul(mat4.tr(state.carX, 0.012, 0), mat4.ry(state.yaw));
        const bodyM = mat4.mul(mat4.mul(mat4.mul(mat4.mul(carM, mat4.tr(0, 0.5 + (state.heave || 0), 0)), mat4.rz(state.roll)), mat4.rx(state.pitch)), mat4.tr(0, -0.5, 0));
        if (!state.car && realCar.ready && !state.parked && tp.wetness <= 0.7) {
          // зеркальная копия видна только там, где асфальт лежит перед ней
          const mir = mat4.mul(mat4.tr(0, 0.03, 0), mat4.mul(mat4.sc(1, -1, 1), bodyM));
          gl.depthFunc(gl.GREATER);
          drawBlend(realCar.body, mir, !state.parked, 1.0, state.parked ? 0.09 : 0.12, false);
          drawBlend(realCar.taillights, mir, !state.parked, lightsOn ? 3.0 : 0.1, 0.35, false);
          drawBlend(realCar.headlights, mir, !state.parked, lightsOn ? 3.0 : 0.1, 0.35, false);
          gl.depthFunc(gl.LESS);
        }
        if (state.car && car20.mesh) {
          // своя модель 2.0
          drawMesh(car20.mesh, car20.turned ? mat4.mul(bodyM, mat4.ry(Math.PI)) : bodyM, true, lightsOn ? 3.6 : 0.4);
        } else if (!state.car && !realCar.ready) {
          drawMesh(meshes.vehicles[0], bodyM, true, 3.0); // запасная машина без модели
        } else if (!state.car) {
          drawMesh(realCar.body, bodyM, true, 1.0);
          drawMesh(realCar.plate, bodyM, true, 1.0);
          // Real Changan UNI-V continuous red LED taillight bar + center brake + F1 diffuser lamp!
          drawMesh(realCar.taillights, bodyM, true, state.braking && state.eng !== "off" ? 6.8 : lightsOn ? 3.6 : 0.12);
          // Real white LED matrix headlights
          drawMesh(realCar.headlights, bodyM, true, !lightsOn ? (state.eng === "off" ? 0.15 : 1.0) : state.parked ? 9.0 : tp.isNight > 0.2 ? 6.4 : 2.6);
          // Real electric active rear spoiler (W_ani)
          const wP = realCar.wingPivot;
          const wingM = mat4.mul(
            mat4.mul(bodyM, mat4.tr(wP[0], wP[1] + state.wingLift * 0.13, wP[2] + state.wingLift * 0.04)),
            mat4.rx(state.wingLift * -0.18)
          );
          drawMesh(realCar.wing, wingM, true, 1.0);
          // All 4 real spinning & steering UNI-V wheels + brake rotors
          for (const wk of ["WHEEL_LF", "WHEEL_RF", "WHEEL_LR", "WHEEL_RR"]) {
            const wObj = realCar.wheels[wk];
            if (!wObj) continue;
            let wm = mat4.mul(carM, mat4.tr(wObj.pos[0], wObj.pos[1], wObj.pos[2]));
            if (wObj.front) wm = mat4.mul(wm, mat4.ry(-state.steer * 0.32));
            wm = mat4.mul(wm, mat4.rx(-state.wheelSpin));
            drawMesh(wObj.mesh, wm, true, 1.0);
          }
        } else {
          drawMesh(meshes.body, bodyM, true, 1.0);
          drawMesh(meshes.taillights, bodyM, true, state.braking ? 6.2 : 3.2);
          const wingM = mat4.mul(
            mat4.mul(bodyM, mat4.tr(0, 0.90 + state.wingLift * 0.14, 2.02 + state.wingLift * 0.07)),
            mat4.rx(state.wingLift * -0.16)
          );
          drawMesh(meshes.wing, wingM, true, 1.0);
          for (const wp of [
            { x: -0.87, z: -1.42, f: true }, { x: 0.87, z: -1.42, f: true },
            { x: -0.89, z:  1.38, f: false }, { x: 0.89, z:  1.38, f: false }
          ]) {
            let wm = mat4.mul(carM, mat4.tr(wp.x, 0.345, wp.z));
            if (wp.f) wm = mat4.mul(wm, mat4.ry(-state.steer * 0.32));
            wm = mat4.mul(wm, mat4.rx(-state.wheelSpin));
            drawMesh(meshes.wheel, wm, true, 1.0);
          }
        }
      }

      // Sky dome pass
      gl.depthFunc(gl.LEQUAL); gl.depthMask(false);
      gl.useProgram(skyProg);
      gl.uniformMatrix4fv(SU.uInvVP, false, invVP);
      gl.uniform3fv(SU.uSunDir, tp.sunDir);
      gl.uniform3fv(SU.uSunColor, tp.sunColor);
      gl.uniform3fv(SU.uSkyZenith, tp.skyZenith);
      gl.uniform3fv(SU.uSkyHorizon, tp.skyHorizon);
      gl.uniform3fv(SU.uFogColor, tp.fogColor);
      gl.uniform1f(SU.uTime, elapsed);
      gl.uniform1f(SU.uIsNight, tp.isNight);
      gl.uniform1f(SU.uHdrScale, activeHdrScale);
      gl.bindVertexArray(fsVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.depthMask(true); gl.depthFunc(gl.LESS);

      // ==================== RENDER PASS 2: HDR BRIGHT-PASS ====================
      gl.disable(gl.DEPTH_TEST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomFboA);
      gl.viewport(0, 0, bloomW, bloomH);
      gl.useProgram(brightProg);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, sceneTex); gl.uniform1i(BU.uTex, 0);
      gl.uniform1f(BU.uThreshold, 1.05);
      gl.uniform1f(BU.uInvHdrScale, 1.0 / activeHdrScale);
      gl.bindVertexArray(fsVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // ==================== RENDER PASS 3: SEPARABLE GAUSSIAN BLOOM ====================
      gl.useProgram(blurProg);
      gl.uniform1i(BLU.uTex, 0);
      for (let pass = 0; pass < 2; pass++) {
        const radius = pass === 0 ? 1.2 : 2.1;
        gl.bindFramebuffer(gl.FRAMEBUFFER, bloomFboB);
        gl.bindTexture(gl.TEXTURE_2D, bloomTexA);
        gl.uniform2f(BLU.uDir, radius / bloomW, 0.0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.bindFramebuffer(gl.FRAMEBUFFER, bloomFboA);
        gl.bindTexture(gl.TEXTURE_2D, bloomTexB);
        gl.uniform2f(BLU.uDir, 0.0, radius / bloomH);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      // ==================== RENDER PASS 4: COMPOSITE + GOD RAYS + ACES ====================
      const sunWorld = [camPos[0] + tp.sunDir[0] * 120, camPos[1] + tp.sunDir[1] * 120, camPos[2] + tp.sunDir[2] * 120];
      const sunProj = projectToScreen(sunWorld[0], sunWorld[1], sunWorld[2], vp);
      const sunScr = sunProj ? [sunProj.x, sunProj.y] : [0.52, 0.78];

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, fboW, fboH);
      gl.useProgram(compProg);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, sceneTex); gl.uniform1i(CU.uScene, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, bloomTexA); gl.uniform1i(CU.uBloom, 1);
      gl.uniform2f(CU.uSunScreen, sunScr[0], sunScr[1]);
      gl.uniform3fv(CU.uSunColor, tp.sunColor);
      gl.uniform1f(CU.uInvHdrScale, 1.0 / activeHdrScale);
      gl.uniform1f(CU.uRays, sunProj ? tp.rays : 0.0);
      gl.uniform1f(CU.uSpeedNorm, speedNorm);
      gl.uniform1f(CU.uBoost, state.boosting ? 1.0 : 0.0);
      gl.uniform1f(CU.uTime, elapsed);
      gl.uniform1f(CU.uBloomStr, tp.bloom + (state.braking ? 0.14 : 0.0));
      gl.uniform1f(CU.uRaySamples, QUALITY[state.qIdx].raySteps);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // ==================== 2D ATMOSPHERIC FX (Tire Water Spray, Rain Streaks, Dawn Motes) ====================
      const fw = fxCanvas.width, fh = fxCanvas.height;
      fx.clearRect(0, 0, fw, fh);

      const glow = (x, y, z, rad, rgb, a, streak) => {
        const q = projectToScreen(x, y, z, vp);
        if (!q) return;
        const px = q.x * fw, py = (1 - q.y) * fh, r = rad * fh / q.w;
        const g = fx.createRadialGradient(px, py, 0, px, py, r);
        g.addColorStop(0, `rgba(${rgb},${a})`); g.addColorStop(1, `rgba(${rgb},0)`);
        fx.fillStyle = g; fx.fillRect(px - r, py - r, r * 2, r * 2);
        if (streak) { fx.fillStyle = `rgba(${rgb},${a * 0.45})`; fx.fillRect(px - r * 2.2, py - 1, r * 4.4, 2); }
      };
      fx.save(); fx.globalCompositeOperation = "lighter";
      // блики видны, когда камера смотрит на машину спереди
      if (state.started && state.lampsOn() && state.camIdx !== 2 && camPos[2] < -2.4)
        for (const x of [-0.68, 0.68]) glow(state.carX + x, 0.72, -2.15, 0.55, "255,244,215", 0.85, true);
      if (state.flame > 0) {
        state.flame -= dt;
        if (camPos[2] > 2.4 && Math.random() < 0.8) for (const x of [-0.6, 0.6]) {
          glow(state.carX + x, 0.34, 2.35, 0.3 + Math.random() * 0.2, "255,120,20", 0.9);
          glow(state.carX + x, 0.34, 2.3, 0.12, "255,240,190", 1);
        }
      }
      fx.restore();

      const fxList = state.fxList || (state.fxList = []);
      const emit = (wx, wy, wz, o) => {
        const q = projectToScreen(wx, wy, wz, vp);
        if (q && fxList.length < 90) fxList.push({ x: q.x * fw, y: (1 - q.y) * fh, t: 0, ...o });
      };
      if (state.started && state.camIdx !== 2) {
        if (state.drifting) for (const x of [-0.85, 0.85]) {
          emit(state.carX + x, 0.15, 1.6, { vx: (Math.random() - 0.5) * 70, vy: -20 - Math.random() * 40, max: 0.8, r: fh * 0.014, a: 0.32 });
          if (Math.random() < 0.6) emit(state.carX + x, 0.08, 1.5, { spark: true, vx: (Math.random() - 0.5) * 260, vy: -60 - Math.random() * 140, max: 0.35 });
        }
        if (state.eng !== "off" && (kmh > 80 || state.eng === "starting") && Math.random() < 0.35)
          emit(state.carX + (Math.random() < 0.5 ? -0.6 : 0.6), 0.34, 2.35, { vx: (Math.random() - 0.5) * 20, vy: -15, max: 0.6, r: fh * 0.008, a: 0.16 });
      }
      for (let i = fxList.length - 1; i >= 0; i--) {
        const q = fxList[i];
        q.t += dt;
        if (q.t >= q.max) { fxList.splice(i, 1); continue; }
        const k = q.t / q.max;
        if (q.spark) q.vy += 500 * dt;
        q.x += q.vx * dt; q.y += q.vy * dt;
        if (q.spark) {
          fx.strokeStyle = `rgba(255,190,80,${1 - k})`; fx.lineWidth = 2;
          fx.beginPath(); fx.moveTo(q.x, q.y); fx.lineTo(q.x - q.vx * 0.03, q.y - q.vy * 0.03); fx.stroke();
        } else {
          const r = q.r * (1 + k * 3.5), g = fx.createRadialGradient(q.x, q.y, 0, q.x, q.y, r);
          g.addColorStop(0, `rgba(205,208,210,${q.a * (1 - k)})`); g.addColorStop(1, "rgba(205,208,210,0)");
          fx.fillStyle = g; fx.fillRect(q.x - r, q.y - r, r * 2, r * 2);
        }
      }
      if (kmh > 80) {
        const p = clamp((kmh - 80) / 150, 0, 1), cx = fw / 2, cy = fh * 0.45, R = Math.hypot(cx, fh - cy);
        fx.strokeStyle = `rgba(255,255,255,${0.08 + p * 0.22})`; fx.lineWidth = 1.5;
        fx.beginPath();
        for (let i = 0; i < 6 + p * 22; i++) {
          const an = Math.random() * Math.PI * 2, r0 = R * (0.62 + Math.random() * 0.25), r1 = r0 + R * (0.06 + p * 0.16);
          fx.moveTo(cx + Math.cos(an) * r0, cy + Math.sin(an) * r0); fx.lineTo(cx + Math.cos(an) * r1, cy + Math.sin(an) * r1);
        }
        fx.stroke();
      }

      // Tire rooster-tail water spray kicked up behind wet wheels at speed
      if (state.camIdx !== 2 && tp.wetness > 0.35 && kmh > 42 && spray.length < 75) {
        const rearL = projectToScreen(state.carX - 0.89, 0.22, 1.62, vp);
        const rearR = projectToScreen(state.carX + 0.89, 0.22, 1.62, vp);
        [rearL, rearR].forEach(p => {
          if (p && Math.random() < clamp(speedNorm * tp.wetness, 0, 0.9)) {
            spray.push({
              x: p.x * fw + (Math.random() - 0.5) * 14,
              y: (1 - p.y) * fh,
              vx: (Math.random() - 0.5) * 65 - state.carVx * 8,
              vy: -35 - Math.random() * 65 * speedNorm,
              life: 0, max: 0.26 + Math.random() * 0.28,
              r: (8 + Math.random() * 14) * (0.6 + speedNorm * 0.6)
            });
          }
        });
      }
      for (let i = spray.length - 1; i >= 0; i--) {
        const s = spray[i];
        s.life += dt;
        if (s.life >= s.max) { spray.splice(i, 1); continue; }
        s.x += s.vx * dt; s.y += s.vy * dt;
        const a = (1 - s.life / s.max) * 0.14 * tp.wetness;
        const rr = s.r * (1 + s.life * 2.2);
        const gr = fx.createRadialGradient(s.x, s.y, 0, s.x, s.y, rr);
        gr.addColorStop(0, `rgba(218, 224, 212, ${a})`);
        gr.addColorStop(1, "rgba(218, 224, 212, 0)");
        fx.fillStyle = gr;
        fx.beginPath(); fx.arc(s.x, s.y, rr, 0, Math.PI * 2); fx.fill();
      }

      // Dynamic Alpine Rain Streaks
      if (tp.rain > 0.1) {
        fx.strokeStyle = `rgba(215, 228, 236, ${0.26 * tp.rain})`;
        fx.lineWidth = 1.25;
        fx.beginPath();
        const windTilt = state.steer * 0.15 + 0.08;
        for (const dr of rainDrops) {
          dr.y += dt * (1.8 + speedNorm * 1.4) * dr.sp;
          dr.x += dt * windTilt * 0.4;
          if (dr.y > 1.05) { dr.y = -0.05; dr.x = Math.random(); }
          if (dr.x < -0.05) dr.x = 1.05; if (dr.x > 1.05) dr.x = -0.05;
          const x = dr.x * fw, y = dr.y * fh;
          fx.moveTo(x, y);
          fx.lineTo(x + dr.len * windTilt, y + dr.len * (1 + speedNorm * 0.5));
        }
        fx.stroke();
      }

      // Floating sunlit golden mist motes
      if (tp.rays > 0.25) {
        fx.fillStyle = `rgba(255, 228, 172, ${0.20 * tp.rays})`;
        for (const mt of motes) {
          mt.y += dt * 0.024 * mt.sp; mt.x += dt * 0.012 * Math.sin(elapsed + mt.r * 5);
          if (mt.y > 1) { mt.y = 0; mt.x = Math.random(); }
          fx.beginPath(); fx.arc(mt.x * fw, mt.y * fh, mt.r, 0, Math.PI * 2); fx.fill();
        }
      }

      // ==================== MINIMAP & PRECISION SPEEDOMETER ====================
      mm.clearRect(0, 0, 192, 192);
      mm.save();
      mm.beginPath(); mm.arc(96, 96, 88, 0, Math.PI * 2); mm.clip();

      // Subtle compass crosshairs
      mm.strokeStyle = "rgba(255,255,255,0.08)"; mm.lineWidth = 1.5;
      mm.beginPath(); mm.moveTo(96, 12); mm.lineTo(96, 180); mm.moveTo(12, 96); mm.lineTo(180, 96); mm.stroke();

      // Real spline road curve matching 3D pass!
      mm.strokeStyle = "rgba(255,255,255,0.68)"; mm.lineWidth = 9; mm.lineCap = "round"; mm.lineJoin = "round";
      mm.beginPath();
      for (let i = 0; i <= 22; i++) {
        const z = -i * 10;
        const [cx] = roadCurveCPU(z, state.roadZ, state.curveA, state.curveB, state.hillA);
        const mx = 96 + cx * 0.72;
        const my = 148 - i * 6.0;
        if (i === 0) mm.moveTo(mx, my); else mm.lineTo(mx, my);
      }
      mm.stroke();

      // Crisp inner lane centerline
      mm.strokeStyle = "rgba(18, 24, 22, 0.55)"; mm.lineWidth = 2; mm.setLineDash([6, 6]);
      mm.stroke(); mm.setLineDash([]);

      // Traffic blips
      if (state.trafficOn) {
        for (const tc of traffic) {
          if (tc.z < 12 && tc.z > -200) {
            const [cx] = roadCurveCPU(tc.z, state.roadZ, state.curveA, state.curveB, state.hillA);
            mm.fillStyle = tc.dir > 0 ? "#f5c678" : "#9bd4ff";
            mm.beginPath(); mm.arc(96 + cx * 0.72 + tc.x * 2.2, 148 + tc.z * 0.6, 4.2, 0, Math.PI * 2); mm.fill();
          }
        }
      }

      // Player chevron arrow
      const px = 96 + state.carX * 2.8, py = 146;
      mm.save(); mm.translate(px, py); mm.rotate(-state.yaw * 1.4);
      mm.fillStyle = "#ff3a28";
      mm.beginPath(); mm.moveTo(0, -10); mm.lineTo(7, 8); mm.lineTo(0, 4); mm.lineTo(-7, 8); mm.closePath(); mm.fill();
      mm.strokeStyle = "#fff"; mm.lineWidth = 1.6; mm.stroke();
      mm.restore();
      mm.restore();

      // Speedometer & telemetry
      elSpeed.textContent = Math.round(kmh);
      elGear.textContent = state.eng === "off" || (state.parked && !state.leaving) ? "P" : state.speedMs < -0.05 ? "R" : (state.boosting ? "S" : "D") + state.gear;
      elGear.classList.toggle("sport", state.boosting);
      const arcLen = clamp((state.rpm - 700) / 6500, 0, 1) * 235.6;
      elRpmArc.setAttribute("stroke-dasharray", `${arcLen.toFixed(1)} 314.2`);
      elRpmArc.setAttribute("stroke", state.rpm > 6100 ? "#ff3a28" : (state.boosting ? "#ff8844" : "#f5c678"));
      elDist.textContent = (state.roadZ / 1000).toFixed(1) + " KM";

      requestAnimationFrame(tick);
    }

    requestAnimationFrame(tick);
  })();
  