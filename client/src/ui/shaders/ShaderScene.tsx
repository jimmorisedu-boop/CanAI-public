import {
  FloatingParticles,
  Shader,
  Strands,
} from 'shaders/react'
import { festivePalette, type ShaderSurfaceKind } from './shaderPreferences'

export interface ShaderSceneProps {
  surface: ShaderSurfaceKind
  theme: 'dark' | 'light'
  active?: boolean
  className?: string
  onUnavailable?: () => void
}

export default function ShaderScene({
  surface,
  theme,
  active = false,
  className,
  onUnavailable,
}: ShaderSceneProps) {
  const festive = festivePalette(theme)
  const rate = active ? 1.35 : 1

  if (surface === 'loading') {
    return (
      <Shader
        className={className}
        disableTelemetry
        onUnavailable={() => onUnavailable?.()}
      >
        <FloatingParticles
          count={70}
          speed={0.2 * rate}
          angle={265}
          angleVariance={16}
          randomness={0.38}
          twinkle={0.45}
          particleSize={1.05}
          softness={0.38}
          particleColor={festive.snow}
          blendMode={theme === 'dark' ? 'screen' : 'normal'}
        />
      </Shader>
    )
  }

  if (surface === 'prompt-accent') {
    return (
      <Shader
        className={className}
        disableTelemetry
        toneMapping="agx"
        onUnavailable={() => onUnavailable?.()}
      >
        <FloatingParticles
          count={active ? 90 : 45}
          speed={active ? 0.24 : 0.14}
          angle={265}
          angleVariance={14}
          randomness={0.35}
          twinkle={0.4}
          particleSize={0.85}
          softness={0.36}
          particleColor={festive.snow}
          blendMode={theme === 'dark' ? 'screen' : 'normal'}
        />
        {active && (
          <Strands
            speed={0.85}
            amplitude={1.4}
            frequency={0.42}
            lineCount={5}
            lineWidth={0.035}
            softness={0.14}
            spread={0.32}
            colorSpace="oklab"
            colorSpeed={1.15}
            stops={[
              { color: festive.crimson, position: 0 },
              { color: festive.gold, position: 0.55 },
              { color: festive.warmLight, position: 1 },
            ]}
            opacity={0.75}
            blendMode="screen"
          />
        )}
      </Shader>
    )
  }

  if (surface === 'canvas') {
    return (
      <Shader
        className={className}
        disableTelemetry
        onUnavailable={() => onUnavailable?.()}
      >
        <FloatingParticles
          count={active ? 140 : 95}
          speed={0.14 * rate}
          angle={265}
          speedVariance={0.38}
          angleVariance={14}
          randomness={0.38}
          twinkle={0.25}
          particleSize={0.95}
          softness={0.38}
          particleColor={festive.snow}
          cursorStrength={0.35}
          opacity={0.78}
          blendMode={theme === 'dark' ? 'screen' : 'normal'}
        />
      </Shader>
    )
  }

  // Gallery hero: transparent background + small two-layer snowfall (no gradients)
  return (
    <Shader
      className={className}
      disableTelemetry
      onUnavailable={() => onUnavailable?.()}
    >
      <FloatingParticles
        count={160}
        speed={0.13}
        angle={266}
        speedVariance={0.35}
        angleVariance={14}
        randomness={0.35}
        twinkle={0.3}
        particleSize={0.85}
        softness={0.35}
        particleColor={festive.snow}
        cursorStrength={0.35}
        opacity={0.55}
        blendMode={theme === 'dark' ? 'screen' : 'normal'}
      />
      <FloatingParticles
        count={70}
        speed={0.2}
        angle={262}
        speedVariance={0.4}
        angleVariance={12}
        randomness={0.45}
        twinkle={0.25}
        particleSize={1.35}
        softness={0.38}
        particleColor={festive.snow}
        cursorStrength={0.5}
        opacity={0.88}
        blendMode={theme === 'dark' ? 'screen' : 'normal'}
      />
    </Shader>
  )
}
