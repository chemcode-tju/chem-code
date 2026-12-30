// Camera-space lighting shared by impostors and triangle meshes.
// All inputs are the viewer's existing display RGB. Never replace element colors.
uniform vec4 atomLight;
uniform float lensFinish;

float lensPow(float x, float exponent) {
    return pow(clamp(x, 0.0, 1.0), exponent);
}

// A soft highlight shoulder preserves shading on white hydrogen and silver.
// The reflection still reaches white, but broad highlights keep their detail.
vec3 lensTone(vec3 color, float facing, float pale) {
    vec3 hi = max(color - .65, vec3(0.));
    vec3 soft = color - hi + .35 * (1. - exp(-hi / .35));
    return mix(color, soft, .24 + .76 * pale) * (1. - (.07 + .18 * pale) * (1. - smoothstep(.0,.5,facing)));
}

vec3 lensShade(vec3 base, vec3 N, vec3 L) {
    float NL = dot(N, L);
    float facing = clamp(N.z, 0.0, 1.0);
    float spec = max(dot(N, normalize(L + vec3(0., 0., 1.))), 0.);
    if (lensFinish < 0.5) {
        return base * (atomLight.x + atomLight.y * max(NL, 0.))
            + vec3(atomLight.z * lensPow(spec, atomLight.w));
    }
    float pale = smoothstep(.45, .96, dot(base,vec3(.25,.62,.13)));
    float edge = (1. - facing) * (1. - facing);
    float bounce = max(-N.y, 0.);
    if (lensFinish < 1.5) {
        // Porcelain. Broad diffuse roll-off, softbox and a narrow top coat.
        float wrap = smoothstep(-0.75, 1.12, NL);
        vec3 body = base * mix(vec3(.26,.31,.39),vec3(.99,.97,.94),wrap);
        body += base * vec3(.145,.115,.09) * bounce * bounce;
        body += vec3(.082) * lensPow(spec, 9.) + vec3(.355) * lensPow(spec, 82.);
        return lensTone(body + vec3(.19,.26,.34) * edge * (.43 + .57 * wrap),facing,pale);
    }
    if (lensFinish < 2.5) {
        // Satin metal. Two soft studio strips in the reflected environment.
        vec3 R = reflect(vec3(0.,0.,-1.),N);
        float horizon = R.y + .22 * R.x;
        float strip = smoothstep(.14,.52,horizon) * (1. - smoothstep(.69,1.18,horizon));
        float floorLight = smoothstep(.32,.94,-horizon);
        float band = lensPow(dot(R, normalize(vec3(-.87,.28,.43))), 15.);
        vec3 body = base * (.43 + .3 * facing + .22 * NL + .38 * strip + .25 * floorLight);
        body += vec3(.15,.17,.20) * (strip + edge) + vec3(.42) * band + vec3(.09,.073,.062) * floorLight;
        return lensTone(body * (1.-.12*pale),facing,pale);
    }
    if (lensFinish < 3.5) {
        // Rim light. Cool edge opposite a warm key, with readable shadow detail.
        float rim = lensPow(dot(N,normalize(vec3(.77,.62,-.05))),4.);
        vec3 key = mix(vec3(.26,.32,.45), vec3(1.06,1.,.92), smoothstep(-.16,1.,NL));
        vec3 body = base * (key + .12 * bounce) + vec3(.42,.67,.86) * rim
            + vec3(.29,.41,.55) * edge + vec3(.31,.29,.27) * lensPow(spec,30.);
        return lensTone(body,facing,pale);
    }
    // Ink. Two soft bands and an element-tinted contour for diagrams.
    float band = .62 + .23 * smoothstep(-.16,-.06,NL) + .16 * smoothstep(.51,.61,NL);
    vec3 paper = base * band + (1.-base) * .08 + vec3(.28) * smoothstep(.936,.958,spec);
    return mix(.13 * base + vec3(.055,.069,.09), paper, smoothstep(.24,.32,facing-.06*pale));
}

vec4 lensMesh(vec3 base, vec3 normal, vec3 light, float alpha) {
    vec3 N = normalize(normal);
    if (N.z < 0.) N = -N;
    if (lensFinish > 5.5) return vec4(base, alpha);
    if (lensFinish > 4.5) {
        // A single front layer. A clear center keeps the solute visible.
        float rim = lensPow(1.-N.z, 1.8);
        float glint = lensPow(dot(N,normalize(vec3(-.38,.55,.88))), 54.);
        float fill = dot(N,normalize(vec3(-.42,.62,.86)));
        float strip = lensPow(dot(N,normalize(vec3(.64,.16,.66))),12.);
        vec3 tint = base * (.71 + .32 * fill) + vec3(.05,.08,.13) * rim;
        tint = mix(tint,vec3(.98,1.,1.),.77 * glint + .18 * rim + .19 * strip);
        return vec4(tint,min(.94,alpha * (.74 + 1.85 * rim + .84 * glint + .15 * strip)));
    }
    return vec4(lensShade(base,N,normalize(light)),alpha);
}
