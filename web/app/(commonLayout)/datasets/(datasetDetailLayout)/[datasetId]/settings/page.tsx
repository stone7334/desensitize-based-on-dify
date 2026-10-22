'use client'

import { cn } from '@langgenius/dify-ui/cn'
import { useState } from 'react'
import { useTranslation } from '#i18n'
import Form from '@/app/components/datasets/settings/form'
import AudioDetectionSection from '@/app/components/datasets/settings/form/components/audio-detection-section'
import FaceDetectionSection from '@/app/components/datasets/settings/form/components/face-detection-section'
import ImageDetectionSection from '@/app/components/datasets/settings/form/components/image-detection-section'
import MemprivacyScopeSection from '@/app/components/datasets/settings/form/components/memprivacy-scope-section'
import SensitiveModelSection from '@/app/components/datasets/settings/form/components/sensitive-model-section'
import TextMaskStyleSection from '@/app/components/datasets/settings/form/components/text-mask-style-section'
import UploadStorageSection from '@/app/components/datasets/settings/form/components/upload-storage-section'
import VideoDetectionSection from '@/app/components/datasets/settings/form/components/video-detection-section'
import WordPdfSegmentSection from '@/app/components/datasets/settings/form/components/word-pdf-segment-section'
import XlsxSegmentSection from '@/app/components/datasets/settings/form/components/xlsx-segment-section'

const Settings = () => {
  const { t } = useTranslation('datasetSettings')
  const [activeTab, setActiveTab] = useState('settings1')

  const tabs = [
    { key: 'settings1', label: '基础参数' },
    { key: 'settings4', label: '模型敏感信息范围' },
    { key: 'settings2', label: '文本检测模型设置' },
    { key: 'settings3', label: '图像检测模型设置' },
    { key: 'settings5', label: t('form.xlsxSegment.tabLabel') },
    { key: 'settings6', label: t('form.wordPdfSegment.tabLabel') },
    { key: 'settings7', label: t('form.faceDetection.tabLabel') },
    { key: 'settings8', label: t('form.audioDetection.tabLabel') },
    { key: 'settings9', label: t('form.videoDetection.tabLabel') },
    { key: 'settings10', label: '存储管理参数' },
  ]

  return (
    <div className="h-full overflow-y-auto">
      <div className="flex flex-col gap-y-0.5 px-6 pt-3 pb-2">
        <div className="system-xl-semibold text-text-primary">{t('title')}</div>
        <div className="system-sm-regular text-text-tertiary">{t('desc')}</div>
      </div>

      {/* Single card wrapping both tab bar and content */}
      <div className="mx-6 rounded-xl border border-divider-deep bg-components-panel-bg pt-1 shadow-xs">
        {/* Tab bar */}
        <div className="flex gap-0 border-b border-divider-subtle px-2">
          {tabs.map((tab) => {
            const isActive = activeTab === tab.key
            return (
              <div
                key={tab.key}
                onClick={() => setActiveTab(tab.key)}
                className={cn(
                  'flex h-9 cursor-pointer items-center rounded-t-lg border-[0.5px] px-4 text-[13px] leading-[18px] font-medium',
                  isActive
                    ? 'border-components-main-nav-nav-button-border bg-[rgb(200_206_218_/_0.55)] font-semibold text-text-primary shadow-xs'
                    : 'border-transparent bg-[rgb(248_249_251)] text-text-tertiary hover:bg-state-base-hover',
                )}
              >
                {tab.label}
              </div>
            )
          })}
        </div>

        {/* Tab content */}
        {activeTab === 'settings1' && <Form />}
        {activeTab === 'settings2' && (
          <div className="px-20 pt-4 pb-8">
            <SensitiveModelSection />
            <div className="mt-6">
              <TextMaskStyleSection />
            </div>
          </div>
        )}
        {activeTab === 'settings4' && (
          <div className="px-20 pt-4 pb-8">
            <MemprivacyScopeSection />
          </div>
        )}
        {activeTab === 'settings3' && (
          <div className="px-20 pt-4 pb-8">
            <ImageDetectionSection />
          </div>
        )}
        {activeTab === 'settings5' && (
          <div className="px-20 pt-4 pb-8">
            <XlsxSegmentSection />
          </div>
        )}
        {activeTab === 'settings6' && (
          <div className="px-20 pt-4 pb-8">
            <WordPdfSegmentSection />
          </div>
        )}
        {activeTab === 'settings7' && (
          <div className="px-20 pt-4 pb-8">
            <FaceDetectionSection />
          </div>
        )}
        {activeTab === 'settings8' && (
          <div className="px-20 pt-4 pb-8">
            <AudioDetectionSection />
          </div>
        )}
        {activeTab === 'settings9' && (
          <div className="px-20 pt-4 pb-8">
            <VideoDetectionSection />
          </div>
        )}
        {activeTab === 'settings10' && (
          <div className="px-20 pt-4 pb-8">
            <UploadStorageSection />
          </div>
        )}
      </div>
    </div>
  )
}

export default Settings
